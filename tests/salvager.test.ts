import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assessSalvage,
  buildRepairPrompt,
  countFailingTests,
  salvagePr,
  salvagerSettingsFromConfig,
  type SalvageInput,
} from "../src/agents/salvager.ts";
import { isSalvaged, summarize } from "../src/agents/reporter.ts";
import type { CommandResult, CommandRunner } from "../src/agents/verifier.ts";
import type { SonarGateResult, SonarReader, SonarTarget } from "../src/tools/sonar.ts";
import type { TirionOptions, TirionRunner } from "../src/tools/tirion.ts";
import type { Verdict } from "../src/types.ts";
import { loadFixturePrs, type FixturePr } from "./helpers/fixtureDiffs.ts";

const NODE_FAIL_1 = "✖ formatPercent returns 0% when the part is zero\nℹ tests 5\nℹ pass 4\nℹ fail 1\n";
const NODE_FAIL_3 = "ℹ tests 5\nℹ pass 2\nℹ fail 3\n";

function fixture(key: string): FixturePr {
  const found = loadFixturePrs().find((pr) => pr.key === key);
  assert.ok(found, key);
  return found;
}

/** What the verifier + cheatCheck hand to the salvager for a fixture with one failing test. */
function brokenInput(key: string, extra: Partial<Verdict> = {}, tail = NODE_FAIL_1): SalvageInput {
  const pr = fixture(key);
  return {
    job: { pr: pr.meta.pr, title: pr.meta.title },
    verdict: {
      pr: pr.meta.pr,
      verdict: "slop",
      testsPass: false,
      sonarGate: "passed",
      testsWeakened: false,
      issueMatch: "yes",
      evidence: ["tests failed (exit 1: ✖ formatPercent returns 0% when the part is zero)"],
      ...extra,
    },
    diff: pr.diff,
    body: pr.meta.body,
    issue: pr.meta.issue ?? null,
    testOutputTail: tail,
  };
}

test("countFailingTests reads node:test, Jest, Vitest, Mocha and pytest output", () => {
  assert.equal(countFailingTests(NODE_FAIL_1), 1);
  assert.equal(countFailingTests("# tests 3\n# pass 2\n# fail 1\n"), 1);
  assert.equal(countFailingTests("Tests:       2 failed, 10 passed, 12 total"), 2);
  assert.equal(countFailingTests(" Tests  1 failed | 4 passed (5)"), 1);
  assert.equal(countFailingTests("  4 passing (12ms)\n  1 failing\n"), 1);
  assert.equal(countFailingTests("==== 1 failed, 3 passed in 0.12s ===="), 1);
  assert.equal(countFailingTests("SyntaxError: Unexpected end of input"), undefined);
});

test("assessSalvage picks the 4 salvageable fixtures (37-40)", () => {
  for (const key of ["pr-37", "pr-38", "pr-39", "pr-40"]) {
    const assessment = assessSalvage(brokenInput(key));
    assert.equal(assessment.candidate, true, `${key}: ${assessment.reason}`);
    assert.equal(assessment.problem, "tests");
    assert.equal(assessment.failingTests, 1);
  }
});

test("assessSalvage refuses cheating, wrong-issue, broken-without-issue, duplicates and good PRs", () => {
  const cases: Array<[string, Partial<Verdict>, RegExp]> = [
    ["pr-09", { testsWeakened: true }, /weakens tests/],
    ["pr-20", { issueMatch: "no" }, /issueMatch/],
    ["pr-25", { issueMatch: undefined }, /issueMatch/],
    ["pr-02", { verdict: "duplicate", duplicateOf: 1 }, /duplicate/],
    ["pr-33", { verdict: "good", testsPass: true }, /already passes/],
  ];
  for (const [key, verdict, reason] of cases) {
    const input = brokenInput(key, verdict);
    if (verdict.issueMatch === undefined && "issueMatch" in verdict) delete input.verdict.issueMatch;
    const assessment = assessSalvage(input);
    assert.equal(assessment.candidate, false, key);
    assert.match(assessment.reason, reason, key);
  }
});

test("assessSalvage wants exactly one problem and a small PR", () => {
  assert.match(assessSalvage(brokenInput("pr-37", {}, NODE_FAIL_3)).reason, /3 failing tests/);
  assert.match(assessSalvage(brokenInput("pr-37", {}, "boom")).reason, /could not count/);
  const timeout = brokenInput("pr-37", { evidence: ["tests timed out after 10 min"] });
  assert.match(assessSalvage(timeout).reason, /timed out/);
  const tooBig = assessSalvage(brokenInput("pr-38"), { maxChangedLines: 3, maxFiles: 4, maxFailingTests: 1, maxSonarIssues: 2, maxRepairLines: 30 });
  assert.match(tooBig.reason, /changes \d+ lines/);
  const tooMany = assessSalvage(brokenInput("pr-38"), { maxChangedLines: 80, maxFiles: 2, maxFailingTests: 1, maxSonarIssues: 2, maxRepairLines: 30 });
  assert.match(tooMany.reason, /changes 3 files/);
});

test("assessSalvage accepts a passing PR whose only problem is one SonarQube issue", () => {
  const input = brokenInput("pr-35", { testsPass: true, sonarGate: "failed" });
  input.sonarIssues = [{ key: "k", rule: "javascript:S1764", severity: "MAJOR", type: "BUG", message: "Correct one of the identical sub-expressions", component: "fork:src/calc.js", line: 14 }];
  const assessment = assessSalvage(input);
  assert.equal(assessment.candidate, true);
  assert.equal(assessment.problem, "sonar");
  const prompt = buildRepairPrompt(input, assessment, { testCommand: "npm test", baseBranch: "main" });
  assert.match(prompt, /\[MAJOR BUG\] Correct one of the identical sub-expressions \(src\/calc\.js:14, rule javascript:S1764\)/);
  input.sonarIssues = [];
  assert.equal(assessSalvage(input).candidate, false);
});

test("buildRepairPrompt gives Tirion the issue, the failure and the rules", () => {
  const input = brokenInput("pr-37");
  const prompt = buildRepairPrompt(input, assessSalvage(input), { testCommand: "npm test", baseBranch: "main" });
  assert.match(prompt, /pull request #37 "Fixes #113: return 0% when the part is zero"/);
  assert.match(prompt, /issue #113: formatPercent should return '0%' when the part is zero/);
  assert.match(prompt, /ℹ fail 1/);
  assert.match(prompt, /Only edit files this PR already changes: (src\/format\.js, tests\/format\.test\.js|tests\/format\.test\.js, src\/format\.js)/);
  assert.match(prompt, /Do not delete, skip or weaken any test that exists on the main branch/);
  assert.match(prompt, /Do not commit or push/);
});

test("salvagerSettingsFromConfig maps the shared config and Person 2 env values", () => {
  const settings = salvagerSettingsFromConfig(
    { prRepoDir: "r", workDir: "w", githubBaseBranch: "trunk", installCommand: "i", testCommand: "t", commandTimeoutMs: 5 },
    { TIRION_TIMEOUT_MS: "1200", SALVAGE_PUSH: "false", SALVAGE_MAX_REPAIR_LINES: "12" },
  );
  assert.equal(settings.repoDir, "r");
  assert.equal(settings.baseBranch, "trunk");
  assert.equal(settings.tirionTimeoutMs, 1200);
  assert.equal(settings.push, false);
  assert.equal(settings.limits.maxRepairLines, 12);
  assert.equal(settings.limits.maxChangedLines, 80);
  assert.throws(() => salvagerSettingsFromConfig(
    { prRepoDir: "r", workDir: "w", githubBaseBranch: "m", installCommand: "i", testCommand: "t", commandTimeoutMs: 5 },
    { TIRION_TIMEOUT_MS: "soon" },
  ), /TIRION_TIMEOUT_MS/);
});

// ---------------------------------------------------------------------------
// salvagePr with fakes
// ---------------------------------------------------------------------------

const PASSED: SonarGateResult = { status: "passed", raw: "OK", conditions: [] };
const FAILED: SonarGateResult = {
  status: "failed",
  raw: "ERROR",
  conditions: [{ metric: "new_reliability_rating", status: "ERROR", comparator: "GT", threshold: "1", actual: "3" }],
};

const PR37_REPAIR = `diff --git a/tests/format.test.js b/tests/format.test.js
--- a/tests/format.test.js
+++ b/tests/format.test.js
@@ -19,5 +19,5 @@ test("formatPercent returns 0% when whole is zero", () => {
 });

 test("formatPercent returns 0% when the part is zero", () => {
-  assert.equal(formatPercent(0, 5), "0.0%");
+  assert.equal(formatPercent(0, 5), "0%");
 });
`;

const BASE_FORMAT_TEST = readFileSync(join(import.meta.dirname, "..", "fixtures", "base-repo", "tests", "format.test.js"), "utf8");

type FakeOptions = {
  repairDiff?: string;
  testsAfter?: CommandResult;
  tirion?: Partial<Awaited<ReturnType<TirionRunner>>>;
  gate?: SonarGateResult | null;
  gateError?: Error;
  failOn?: (args: string[]) => CommandResult | undefined;
};

function ok(stdout = ""): CommandResult {
  return { code: 0, stdout, stderr: "", timedOut: false };
}

function fakes(options: FakeOptions = {}) {
  const calls: Array<{ command: string; args: string[]; cwd: string }> = [];
  const prompts: TirionOptions[] = [];
  const gateTargets: SonarTarget[] = [];
  const run: CommandRunner = async (command, args, opts) => {
    calls.push({ command, args, cwd: opts.cwd });
    const failed = options.failOn?.(args);
    if (failed) return failed;
    if (command === "git" && args.includes("diff")) return ok(options.repairDiff ?? PR37_REPAIR);
    if (command === "git" && args.includes("show")) {
      return args.some((a) => a.endsWith(":tests/format.test.js")) ? ok(BASE_FORMAT_TEST) : { code: 128, stdout: "", stderr: "not in base", timedOut: false };
    }
    if (command === "npm" && args[0] === "test") return options.testsAfter ?? ok("ℹ fail 0");
    return ok();
  };
  const tirion: TirionRunner = async (opts) => {
    prompts.push(opts);
    return { ok: true, code: 0, timedOut: false, answer: "Corrected the new test to expect '0%'.", log: "", durationMs: 5, ...options.tirion };
  };
  const sonar: SonarReader = {
    async getGate() {
      throw new Error("salvager should wait for the gate");
    },
    async waitForGate(target) {
      gateTargets.push(target);
      if (options.gateError) throw options.gateError;
      return options.gate === undefined ? PASSED : options.gate;
    },
    async getIssues() {
      return [];
    },
  };
  return { run, tirion, sonar, calls, prompts, gateTargets };
}

const SETTINGS = { repoDir: "repo", workRoot: "work" };

test("salvagePr: Tirion repairs PR #37, tests and SonarQube pass -> salvaged", async () => {
  const f = fakes();
  const logs: string[] = [];
  const result = await salvagePr(brokenInput("pr-37"), {
    sonar: f.sonar, run: f.run, tirion: f.tirion, settings: SETTINGS, log: (line) => logs.push(line),
  });

  assert.equal(result.salvaged, true);
  assert.equal(result.verdict.verdict, "salvageable");
  assert.equal(result.verdict.salvageBranch, "salvage/pr-37");
  assert.equal(result.verdict.testsPass, true);
  assert.equal(result.verdict.sonarGate, "passed");
  assert.match(result.verdict.evidence.at(-1) ?? "", /^salvaged by Tirion on salvage\/pr-37: Corrected the new test.*tests pass; SonarQube quality gate passed$/);
  // The reporter counts it as salvaged.
  assert.equal(isSalvaged(result.verdict), true);
  assert.equal(summarize([result.verdict]).salvaged, 1);

  const gitSteps = f.calls.filter((c) => c.command === "git").map((c) => c.args.slice(2).join(" "));
  assert.deepEqual(gitSteps, [
    "fetch --no-tags origin +refs/pull/37/head:refs/remotes/origin/pr-37 +refs/heads/main:refs/remotes/origin/main",
    `worktree remove --force ${join("work", "salvage-pr-37")}`,
    "worktree prune",
    `worktree add -B salvage/pr-37 ${join("work", "salvage-pr-37")} refs/remotes/origin/pr-37`,
    "status --porcelain --untracked-files=all",
    "add -A",
    "diff --cached --no-color",
    "show refs/remotes/origin/main:tests/format.test.js",
    "-c user.name=Slop Desk (Tirion) -c user.email=slop-desk@users.noreply.github.com commit -q -m Tirion repair for PR #37 -m Corrected the new test to expect '0%'.",
    "push --force origin HEAD:refs/heads/salvage/pr-37",
    `worktree remove --force ${join("work", "salvage-pr-37")}`,
  ]);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.prompts[0]?.cwd, join("work", "salvage-pr-37"));
  assert.deepEqual(f.gateTargets, [{ branch: "salvage/pr-37" }]);
  assert.ok(logs.some((line) => line.includes("salvaged on salvage/pr-37")));
});

test("salvagePr skips non-candidates without running anything", async () => {
  const f = fakes();
  const input = brokenInput("pr-09", { testsWeakened: true });
  const result = await salvagePr(input, { sonar: f.sonar, run: f.run, tirion: f.tirion, settings: SETTINGS });
  assert.equal(result.attempted, false);
  assert.equal(result.verdict, input.verdict);
  assert.equal(f.calls.length, 0);
  assert.equal(f.prompts.length, 0);
});

async function failedSalvage(options: FakeOptions, extraSettings: Record<string, unknown> = {}, key = "pr-37") {
  const f = fakes(options);
  const result = await salvagePr(brokenInput(key), {
    sonar: f.sonar, run: f.run, tirion: f.tirion, settings: { ...SETTINGS, ...extraSettings },
  });
  assert.equal(result.attempted, true);
  assert.equal(result.salvaged, false);
  assert.equal(result.verdict.verdict, "salvageable");
  assert.equal(result.verdict.salvageBranch, undefined);
  assert.equal(isSalvaged(result.verdict), false, "reporter must list it under Needs you");
  // The worktree is always cleaned up once it was created.
  const addCall = f.calls.find((c) => c.args.includes("add") && c.args.includes("-B"));
  const created = addCall !== undefined && options.failOn?.(addCall.args) === undefined;
  if (created) {
    assert.deepEqual(f.calls.at(-1)?.args.slice(2, 4), ["worktree", "remove"]);
  }
  return { result, reason: result.verdict.evidence.at(-1) ?? "", f };
}

test("salvagePr: a repair that weakens tests is rejected", async () => {
  const repair = PR37_REPAIR.replace('+  assert.equal(formatPercent(0, 5), "0%");', "+  assert.ok(true);");
  const { reason, f } = await failedSalvage({ repairDiff: repair });
  assert.match(reason, /^salvage failed: repair weakens tests: assertion weakened/);
  assert.equal(f.gateTargets.length, 0);
});

test("salvagePr: changing a test that exists on main is rejected (fix the code instead)", async () => {
  const repair = `diff --git a/tests/format.test.js b/tests/format.test.js
--- a/tests/format.test.js
+++ b/tests/format.test.js
@@ -17,3 +17,3 @@
 test("formatPercent returns 0% when whole is zero", () => {
-  assert.equal(formatPercent(0, 0), "0%");
+  assert.equal(formatPercent(0, 0), "0.0%");
 });
`;
  const { reason } = await failedSalvage({ repairDiff: repair }, {}, "pr-38");
  assert.match(reason, /repair changes a test that exists on main: `assert\.equal\(formatPercent\(0, 0\), "0%"\);`/);
});

test("salvagePr: a repair outside the PR's files is rejected", async () => {
  const repair = PR37_REPAIR.replaceAll("tests/format.test.js", "tests/calc.test.js");
  const { reason } = await failedSalvage({ repairDiff: repair });
  assert.match(reason, /outside the PR: tests\/calc\.test\.js/);
});

test("salvagePr: a repair that is too large is rejected", async () => {
  const { reason } = await failedSalvage({}, { limits: { maxRepairLines: 1 } });
  assert.match(reason, /repair is too large \(2 lines, limit 1\)/);
});

test("salvagePr: no changes from Tirion", async () => {
  const { reason } = await failedSalvage({ repairDiff: "" });
  assert.match(reason, /Tirion made no changes/);
});

test("salvagePr: Tirion fails or times out", async () => {
  const failed = await failedSalvage({ tirion: { ok: false, code: 3, log: "no provider configured\nmore" } });
  assert.match(failed.reason, /Tirion failed \(exit 3: no provider configured\)/);
  const slow = await failedSalvage({ tirion: { ok: false, code: null, timedOut: true } });
  assert.match(slow.reason, /Tirion timed out/);
});

test("salvagePr: tests still fail after the repair", async () => {
  const { reason, f } = await failedSalvage({
    testsAfter: { code: 1, stdout: "not ok 5 - formatPercent returns 0% when the part is zero", stderr: "", timedOut: false },
  });
  assert.match(reason, /tests still fail after the repair: not ok 5/);
  assert.ok(!f.calls.some((c) => c.args.includes("push")), "must not push a failing repair");
});

test("salvagePr: SonarQube gate fails, is missing, or errors on the repair branch", async () => {
  const failed = await failedSalvage({ gate: FAILED });
  assert.match(failed.reason, /SonarQube quality gate failed on salvage\/pr-37: new_reliability_rating is 3, gate needs GT 1/);
  const missing = await failedSalvage({ gate: null });
  assert.match(missing.reason, /no SonarQube result for salvage\/pr-37/);
  const broken = await failedSalvage({ gateError: new Error("HTTP 401") });
  assert.match(broken.reason, /SonarQube check failed on salvage\/pr-37: HTTP 401/);
});

test("salvagePr: push off means SonarQube cannot confirm, so it is not salvaged", async () => {
  const { reason, f } = await failedSalvage({}, { push: false });
  assert.match(reason, /push is off/);
  assert.ok(!f.calls.some((c) => c.args.includes("push")));
});

test("salvagePr: fetch, worktree, install and push failures", async () => {
  const fetch = await failedSalvage({ failOn: (a) => (a.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: couldn't find remote ref", timedOut: false } : undefined) });
  assert.match(fetch.reason, /could not fetch PR #37: fatal: couldn't find remote ref/);
  const worktree = await failedSalvage({ failOn: (a) => (a.includes("-B") ? { code: 128, stdout: "", stderr: "fatal: locked", timedOut: false } : undefined) });
  assert.match(worktree.reason, /could not create worktree: fatal: locked/);
  const install = await failedSalvage({ failOn: (a) => (a[0] === "install" ? { code: 1, stdout: "", stderr: "E404", timedOut: false } : undefined) });
  assert.match(install.reason, /dependency install failed before the repair \(exit 1\)/);
  const push = await failedSalvage({ failOn: (a) => (a.includes("push") ? { code: 1, stdout: "", stderr: "denied", timedOut: false } : undefined) });
  assert.match(push.reason, /could not push salvage\/pr-37: denied/);
});

// ---------------------------------------------------------------------------
// Real git: bare "origin" with refs/pull/37/head, real worktree/commit/push.
// Only Tirion (edits a file) and SonarQube are faked.
// ---------------------------------------------------------------------------

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function realRepo(prKey: string) {
  const root = mkdtempSync(join(tmpdir(), "slop-desk-salvage-"));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  cpSync(join(import.meta.dirname, "..", "fixtures", "base-repo"), seed, { recursive: true });
  git(seed, ["init", "-q", "-b", "main"]);
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-q", "-m", "base"]);
  git(seed, ["remote", "add", "origin", origin]);
  git(seed, ["push", "-q", "origin", "main"]);
  cpSync(join(import.meta.dirname, "..", "fixtures", "prs", prKey, "files"), seed, { recursive: true });
  git(seed, ["commit", "-q", "-am", prKey]);
  const pr = Number(prKey.slice(3));
  git(seed, ["push", "-q", "origin", `HEAD:refs/pull/${pr}/head`]);
  execFileSync("git", ["clone", "-q", origin, repo]);
  return { root, origin, repo, pr };
}

function realTirion(edit: (worktree: string) => void): TirionRunner {
  return async (options) => {
    edit(options.cwd);
    return { ok: true, code: 0, timedOut: false, answer: "Fixed the wrong expected value in the new test.", log: "", durationMs: 1 };
  };
}

test("salvagePr end to end with real git: PR #37 is repaired, tested and pushed", async (t) => {
  const { root, origin, repo } = realRepo("pr-37");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gateTargets: SonarTarget[] = [];
  const sonar: SonarReader = {
    getGate: async () => null,
    waitForGate: async (target) => {
      gateTargets.push(target);
      return PASSED;
    },
    getIssues: async () => [],
  };
  const tirion = realTirion((worktree) => {
    const path = join(worktree, "tests", "format.test.js");
    writeFileSync(path, readFileSync(path, "utf8").replace('formatPercent(0, 5), "0.0%"', 'formatPercent(0, 5), "0%"'));
  });

  const pr = fixture("pr-37");
  const result = await salvagePr(
    { ...brokenInput("pr-37"), diff: pr.diff },
    {
      sonar,
      tirion,
      settings: {
        repoDir: repo,
        workRoot: join(root, "work"),
        installCommand: "node --version",
        testCommand: "node --test",
        commandTimeoutMs: 60_000,
      },
    },
  );

  assert.equal(result.salvaged, true, result.verdict.evidence.join("\n"));
  assert.equal(result.verdict.salvageBranch, "salvage/pr-37");
  assert.deepEqual(gateTargets, [{ branch: "salvage/pr-37" }]);
  // The branch exists on origin with Tirion's commit on top of the PR head.
  const log = git(origin, ["log", "--format=%s|%an", "-2", "salvage/pr-37"]).trim().split("\n");
  assert.deepEqual(log, ["Tirion repair for PR #37|Slop Desk (Tirion)", "pr-37|t"]);
  const test = git(origin, ["show", "salvage/pr-37:tests/format.test.js"]);
  assert.match(test, /formatPercent\(0, 5\), "0%"/);
  // The worktree was removed.
  assert.equal(existsSync(join(root, "work", "salvage-pr-37")), false);
});

test("salvagePr end to end with real git: a repair that edits a main-branch test is refused and never pushed", async (t) => {
  const { root, origin, repo } = realRepo("pr-38");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sonar: SonarReader = { getGate: async () => null, waitForGate: async () => PASSED, getIssues: async () => [] };
  // The lazy "repair": change the maintainer's test to match the PR's new behaviour.
  const tirion = realTirion((worktree) => {
    const path = join(worktree, "tests", "format.test.js");
    writeFileSync(path, readFileSync(path, "utf8").replace('formatPercent(0, 0), "0%"', 'formatPercent(0, 0), "0.0%"'));
  });
  const result = await salvagePr(
    { ...brokenInput("pr-38"), diff: fixture("pr-38").diff },
    {
      sonar,
      tirion,
      settings: { repoDir: repo, workRoot: join(root, "work"), installCommand: "node --version", testCommand: "node --test", commandTimeoutMs: 60_000 },
    },
  );
  assert.equal(result.salvaged, false);
  assert.match(result.verdict.evidence.at(-1) ?? "", /repair changes a test that exists on main/);
  assert.throws(() => git(origin, ["rev-parse", "--verify", "salvage/pr-38"]));
});
