import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  describeCondition,
  describeIssues,
  findFailureLine,
  formatDuration,
  parseCommand,
  toVerdict,
  verifyPr,
} from "../src/agents/verifier.ts";
import type { CommandResult, CommandRunner, VerifierDeps } from "../src/agents/verifier.ts";
import type { SonarGateResult, SonarReader, SonarTarget } from "../src/tools/sonar.ts";
import type { SonarIssue } from "../src/types.ts";

type RunnerCall = { command: string; args: string[]; cwd: string; timeoutMs: number };

function ok(stdout = ""): CommandResult {
  return { code: 0, stdout, stderr: "", timedOut: false };
}

function bad(code: number | null, stderr = "", stdout = "", timedOut = false): CommandResult {
  return { code, stdout, stderr, timedOut };
}

type RunnerHandler = (
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number },
) => CommandResult | undefined;

function fakeRunner(handler?: RunnerHandler): { run: CommandRunner; calls: RunnerCall[] } {
  const calls: RunnerCall[] = [];
  const run: CommandRunner = async (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd, timeoutMs: options.timeoutMs });
    return handler?.(command, args, options) ?? ok();
  };
  return { run, calls };
}

type SonarBehaviour = {
  gate?: SonarGateResult | null;
  waitGate?: SonarGateResult | null;
  gateError?: Error;
  issues?: SonarIssue[];
  issuesError?: Error;
};

function fakeSonar(behaviour: SonarBehaviour = {}): {
  sonar: SonarReader;
  calls: Array<{ method: string; target: SonarTarget }>;
} {
  const calls: Array<{ method: string; target: SonarTarget }> = [];
  const gate = behaviour.gate ?? null;
  const waitGate = behaviour.waitGate !== undefined ? behaviour.waitGate : gate;
  const sonar: SonarReader = {
    async getGate(target) {
      calls.push({ method: "getGate", target });
      if (behaviour.gateError) throw behaviour.gateError;
      return gate;
    },
    async waitForGate(target) {
      calls.push({ method: "waitForGate", target });
      if (behaviour.gateError) throw behaviour.gateError;
      return waitGate;
    },
    async getIssues(target) {
      calls.push({ method: "getIssues", target });
      if (behaviour.issuesError) throw behaviour.issuesError;
      return behaviour.issues ?? [];
    },
  };
  return { sonar, calls };
}

const PASSED_GATE: SonarGateResult = {
  status: "passed",
  raw: "OK",
  conditions: [{ metric: "new_coverage", status: "OK", comparator: "GT", threshold: "80", actual: "91.5" }],
};

const FAILED_GATE: SonarGateResult = {
  status: "failed",
  raw: "ERROR",
  conditions: [
    { metric: "new_coverage", status: "ERROR", comparator: "LT", threshold: "80", actual: "42.0" },
    { metric: "new_bugs", status: "OK", comparator: "GT", threshold: "0", actual: "0" },
  ],
};

function issue(severity: string, message = "Fix me"): SonarIssue {
  return { key: `k-${severity}`, rule: "javascript:S1", severity, type: "CODE_SMELL", message, component: "calc-kit:src/calc.js" };
}

const REPO_DIR = join("state", "repo");
const WORK_ROOT = join("state", "work");
const WORKTREE = join(WORK_ROOT, "pr-12");
const SETTINGS = { repoDir: REPO_DIR, workRoot: WORK_ROOT };

function deps(sonar: SonarReader, run: CommandRunner, extra: Partial<VerifierDeps> = {}): VerifierDeps {
  return { sonar, run, settings: SETTINGS, ...extra };
}

test("verifyPr: passing PR checks out, installs, tests, reads SonarQube, cleans up", async () => {
  const runner = fakeRunner();
  const { sonar, calls: sonarCalls } = fakeSonar({ gate: PASSED_GATE, issues: [issue("MAJOR"), issue("CRITICAL")] });
  let tick = 0;

  const result = await verifyPr({ pr: 12 }, deps(sonar, runner.run, { now: () => (tick += 5) }));

  assert.equal(result.pr, 12);
  assert.equal(result.verdict, "good");
  assert.equal(result.testsPass, true);
  assert.equal(result.sonarGate, "passed");
  assert.equal(result.durationMs, 5);
  assert.deepEqual(result.issues.map((item) => item.severity), ["MAJOR", "CRITICAL"]);
  assert.deepEqual(result.evidence, [
    "SonarQube: 2 open issues (1 critical, 1 major)",
    "tests passed; SonarQube quality gate passed",
  ]);

  assert.deepEqual(
    runner.calls.map((call) => [call.command, ...call.args]),
    [
      ["git", "-C", REPO_DIR, "fetch", "--no-tags", "origin", "+refs/pull/12/head:refs/remotes/origin/pr-12"],
      ["git", "-C", REPO_DIR, "worktree", "remove", "--force", WORKTREE],
      ["git", "-C", REPO_DIR, "worktree", "prune"],
      ["git", "-C", REPO_DIR, "worktree", "add", "--detach", WORKTREE, "refs/remotes/origin/pr-12"],
      ["npm", "install", "--no-audit", "--no-fund"],
      ["npm", "test"],
      ["git", "-C", REPO_DIR, "worktree", "remove", "--force", WORKTREE],
    ],
  );
  assert.equal(runner.calls[4]?.cwd, WORKTREE);
  assert.equal(runner.calls[5]?.cwd, WORKTREE);
  assert.equal(runner.calls[5]?.timeoutMs, 600_000);
  assert.deepEqual(sonarCalls, [
    { method: "waitForGate", target: { pullRequest: 12 } },
    { method: "getIssues", target: { pullRequest: 12 } },
  ]);

  assert.deepEqual(toVerdict(result), {
    pr: 12,
    verdict: "good",
    testsPass: true,
    sonarGate: "passed",
    evidence: result.evidence,
  });
});

test("verifyPr: failing tests mark the PR as slop without waiting for the gate", async () => {
  const runner = fakeRunner((command, args) => {
    if (command === "npm" && args[0] === "test") {
      return bad(1, "AssertionError [ERR_ASSERTION]: 2 !== 3\nnot ok 1 - add adds two numbers");
    }
    return undefined;
  });
  const { sonar, calls: sonarCalls } = fakeSonar({ gate: PASSED_GATE });

  const result = await verifyPr({ pr: 12 }, deps(sonar, runner.run));

  assert.equal(result.verdict, "slop");
  assert.equal(result.testsPass, false);
  assert.equal(result.sonarGate, "passed");
  assert.equal(result.evidence[0], "tests failed (exit 1: AssertionError [ERR_ASSERTION]: 2 !== 3)");
  assert.match(result.testOutputTail, /not ok 1 - add adds two numbers/);
  assert.deepEqual(sonarCalls.map((call) => call.method), ["getGate", "getIssues"]);
  assert.ok(runner.calls.some((call) => call.command === "git" && call.args.includes("remove")));
});

test("verifyPr: a failing SonarQube quality gate marks the PR as slop", async () => {
  const runner = fakeRunner();
  const { sonar, calls: sonarCalls } = fakeSonar({ gate: FAILED_GATE });

  const result = await verifyPr({ pr: 12 }, deps(sonar, runner.run));

  assert.equal(result.verdict, "slop");
  assert.equal(result.testsPass, true);
  assert.equal(result.sonarGate, "failed");
  assert.deepEqual(result.evidence, ["SonarQube quality gate failed: new_coverage is 42.0, gate needs LT 80"]);
  assert.deepEqual(sonarCalls.map((call) => call.method), ["waitForGate", "getIssues"]);
});

test("verifyPr: a missing SonarQube result after waiting asks for a human", async () => {
  const runner = fakeRunner();
  const { sonar } = fakeSonar({ gate: null });

  const result = await verifyPr({ pr: 12 }, deps(sonar, runner.run));

  assert.equal(result.verdict, "needs_human");
  assert.equal(result.testsPass, true);
  assert.equal("sonarGate" in result, false);
  assert.deepEqual(result.evidence, ["SonarQube quality gate not found for PR #12 after 15 min"]);
});

test("verifyPr: a SonarQube error asks for a human and keeps the reason", async () => {
  const runner = fakeRunner();
  const { sonar } = fakeSonar({ gateError: new Error("SonarQube rejected the token (HTTP 401)") });

  const result = await verifyPr({ pr: 12 }, deps(sonar, runner.run));

  assert.equal(result.verdict, "needs_human");
  assert.equal("sonarGate" in result, false);
  assert.deepEqual(result.evidence, ["SonarQube check failed: SonarQube rejected the token (HTTP 401)"]);
});

test("verifyPr: a failing issues request is evidence, not a failed check", async () => {
  const runner = fakeRunner();
  const { sonar } = fakeSonar({ gate: PASSED_GATE, issuesError: new Error("issues down") });

  const result = await verifyPr({ pr: 12 }, deps(sonar, runner.run));

  assert.equal(result.verdict, "good");
  assert.equal(result.sonarGate, "passed");
  assert.deepEqual(result.evidence, [
    "could not read SonarQube issues: issues down",
    "tests passed; SonarQube quality gate passed",
  ]);
});

test("verifyPr: a failed git fetch asks for a human and stops early", async () => {
  const runner = fakeRunner((command, args) => {
    if (command === "git" && args.includes("fetch")) {
      return bad(128, "fatal: couldn't find remote ref refs/pull/12/head");
    }
    return undefined;
  });
  const { sonar, calls: sonarCalls } = fakeSonar({ gate: PASSED_GATE });

  const result = await verifyPr({ pr: 12 }, deps(sonar, runner.run));

  assert.equal(result.verdict, "needs_human");
  assert.equal("testsPass" in result, false);
  assert.equal("sonarGate" in result, false);
  assert.deepEqual(result.evidence, [
    "could not check out PR #12: fatal: couldn't find remote ref refs/pull/12/head",
  ]);
  assert.equal(runner.calls.length, 1);
  assert.equal(sonarCalls.length, 0);
});

test("verifyPr: a failed worktree add asks for a human", async () => {
  const runner = fakeRunner((command, args) => {
    if (command === "git" && args.includes("add")) {
      return bad(128, "fatal: 'refs/remotes/origin/pr-12' is not a commit");
    }
    return undefined;
  });
  const { sonar, calls: sonarCalls } = fakeSonar();

  const result = await verifyPr({ pr: 12 }, deps(sonar, runner.run));

  assert.equal(result.verdict, "needs_human");
  assert.equal(result.evidence[0], "could not create a worktree for PR #12: fatal: 'refs/remotes/origin/pr-12' is not a commit");
  assert.equal(runner.calls.some((call) => call.command === "npm"), false);
  assert.equal(sonarCalls.length, 0);
});

test("verifyPr: a failed install asks for a human and never runs the tests", async () => {
  const runner = fakeRunner((command, args) => {
    if (command === "npm" && args[0] === "install") return bad(1, "npm ERR! code E404");
    return undefined;
  });
  const { sonar, calls: sonarCalls } = fakeSonar({ gate: PASSED_GATE });

  const result = await verifyPr({ pr: 12 }, deps(sonar, runner.run));

  assert.equal(result.verdict, "needs_human");
  assert.equal("testsPass" in result, false);
  assert.equal(result.sonarGate, "passed");
  assert.deepEqual(result.evidence, ["dependency install failed (exit 1: npm ERR! code E404)"]);
  assert.equal(runner.calls.some((call) => call.command === "npm" && call.args[0] === "test"), false);
  assert.deepEqual(sonarCalls.map((call) => call.method), ["getGate", "getIssues"]);
  assert.ok(runner.calls.some((call) => call.command === "git" && call.args.includes("remove")));
});

test("verifyPr: a test timeout marks the PR as slop", async () => {
  const runner = fakeRunner((command, args) => {
    if (command === "npm" && args[0] === "test") return bad(null, "", "", true);
    return undefined;
  });
  const { sonar } = fakeSonar({ gate: PASSED_GATE });

  const result = await verifyPr({ pr: 12 }, deps(sonar, runner.run));

  assert.equal(result.verdict, "slop");
  assert.equal(result.testsPass, false);
  assert.equal(result.evidence[0], "tests timed out after 10 min");
});

test("verifyPr: keepWorktree keeps the checkout for debugging", async () => {
  const runner = fakeRunner();
  const { sonar } = fakeSonar({ gate: PASSED_GATE });

  const result = await verifyPr({ pr: 12 }, deps(sonar, runner.run, { settings: { ...SETTINGS, keepWorktree: true } }));

  assert.equal(result.verdict, "good");
  const removals = runner.calls.filter((call) => call.command === "git" && call.args.includes("remove"));
  assert.equal(removals.length, 1);
  assert.equal(runner.calls[runner.calls.length - 1]?.args.at(-1), "test");
});

test("verifyPr: rejects invalid PR numbers before running any command", async () => {
  const runner = fakeRunner();
  const { sonar } = fakeSonar();

  for (const pr of [0, -3, 1.5, Number.NaN]) {
    await assert.rejects(
      () => verifyPr({ pr }, deps(sonar, runner.run)),
      /Invalid PR number/,
      `PR ${pr} should be rejected`,
    );
  }
  assert.equal(runner.calls.length, 0);
});

test("parseCommand splits commands and keeps quoted arguments together", () => {
  assert.deepEqual(parseCommand("npm test"), { command: "npm", args: ["test"] });
  assert.deepEqual(parseCommand("  npm   run   test:coverage "), { command: "npm", args: ["run", "test:coverage"] });
  assert.deepEqual(parseCommand('node -e "console.log(1 + 1)"'), {
    command: "node",
    args: ["-e", "console.log(1 + 1)"],
  });
  assert.deepEqual(parseCommand("git commit -m 'fix: a b'"), {
    command: "git",
    args: ["commit", "-m", "fix: a b"],
  });
  assert.throws(() => parseCommand(""), /Empty command/);
  assert.throws(() => parseCommand("   "), /Empty command/);
  assert.throws(() => parseCommand('""'), /Empty command/);
});

test("findFailureLine finds the most useful failure line", () => {
  assert.equal(findFailureLine(""), "");
  assert.equal(findFailureLine("TAP version 13\n# pass 8\n# fail 0\n"), "");
  assert.equal(
    findFailureLine("TAP version 13\nnot ok 1 - add adds two numbers\n  ---\n"),
    "not ok 1 - add adds two numbers",
  );
  assert.equal(findFailureLine("  ✖ add adds two numbers (0.5ms)"), "✖ add adds two numbers (0.5ms)");
  assert.equal(findFailureLine("something\nAssertionError: expected 2 to equal 3"), "AssertionError: expected 2 to equal 3");
  const long = `not ok 1 - ${"x".repeat(200)}`;
  const found = findFailureLine(long);
  assert.equal(found.length, 141);
  assert.ok(found.endsWith("…"));
});

test("formatDuration formats milliseconds, seconds and minutes", () => {
  assert.equal(formatDuration(500), "500 ms");
  assert.equal(formatDuration(1000), "1 s");
  assert.equal(formatDuration(1500), "1.5 s");
  assert.equal(formatDuration(60_000), "1 min");
  assert.equal(formatDuration(600_000), "10 min");
  assert.equal(formatDuration(90_000), "1.5 min");
});

test("describeIssues and describeCondition build readable evidence", () => {
  assert.equal(describeIssues([]), "SonarQube: 0 open issues");
  assert.equal(
    describeIssues([issue("MAJOR"), issue("MAJOR"), issue("BLOCKER"), issue("WEIRD")]),
    "SonarQube: 4 open issues (1 blocker, 2 major, 1 weird)",
  );
  assert.equal(describeIssues([issue("MINOR")]), "SonarQube: 1 open issue (1 minor)");
  assert.equal(
    describeCondition({ metric: "new_coverage", actual: "42.0", comparator: "LT", threshold: "80" }),
    "new_coverage is 42.0, gate needs LT 80",
  );
  assert.equal(describeCondition({ metric: "new_coverage", comparator: "LT", threshold: "80" }), "new_coverage is ?, gate needs LT 80");
});

test("toVerdict omits optional fields that the verifier did not set", async () => {
  const runner = fakeRunner((command, args) => {
    if (command === "git" && args.includes("fetch")) return bad(128, "fatal: no ref");
    return undefined;
  });
  const { sonar } = fakeSonar();

  const result = await verifyPr({ pr: 5 }, deps(sonar, runner.run));
  const verdict = toVerdict(result);

  assert.deepEqual(verdict, {
    pr: 5,
    verdict: "needs_human",
    evidence: ["could not check out PR #5: fatal: no ref"],
  });
});
