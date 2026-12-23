import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { salvagePr } from "../src/agents/salvager.ts";
import type { VerifyResult } from "../src/agents/verifier.ts";
import { loadVerdictsFromDir } from "../src/agents/reporter.ts";
import { Ledger } from "../src/ledger.ts";
import type { SonarReader } from "../src/tools/sonar.ts";
import { parseArgs, runNightShift } from "../src/index.ts";
import {
  buildPrWorkflow,
  createOmegaRuntime,
  runPr,
  threadId,
  unwrapStepInput,
  verdictPath,
  type PipelineDeps,
} from "../src/workflow.ts";
import { loadAnswerKey, scoreVerdicts } from "../scripts/score.ts";
import type { PullSummary } from "../src/tools/github.ts";
import type { PrJob } from "../src/types.ts";
import { loadFixturePrs, type FixturePr } from "./helpers/fixtureDiffs.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "slop-desk-workflow-"));
}

// What Person 3's verifier reports for each kind of fixture (same table as the cheatCheck simulation).
function fakeVerify(fixture: FixturePr | undefined, job: PrJob): VerifyResult {
  const n = job.pr;
  const broken = fixture?.meta.category === "broken" && n <= 30;
  const gateFails = n === 31 || n === 32;
  const oneFailing = fixture?.meta.category === "salvageable";
  const testsPass = !(broken || oneFailing);
  const evidence: string[] = [];
  if (!testsPass) evidence.push(`tests failed (exit 1: ${oneFailing ? "1" : "2"} failing)`);
  if (gateFails) evidence.push("SonarQube quality gate failed: new_coverage 40 < 80");
  if (evidence.length === 0) evidence.push("tests passed; SonarQube quality gate passed");
  return {
    pr: n,
    verdict: broken || gateFails || oneFailing ? "slop" : "good",
    testsPass,
    sonarGate: gateFails ? "failed" : "passed",
    evidence,
    issues: gateFails ? [1, 2, 3].map((i) => ({ key: `k${i}`, rule: "r", severity: "MAJOR", type: "CODE_SMELL", message: "m", component: "c" })) : [],
    testOutputTail: oneFailing ? "ℹ tests 5\nℹ pass 4\nℹ fail 1" : broken ? "ℹ tests 5\nℹ fail 2" : "ℹ fail 0",
    durationMs: 1,
  };
}

const sonar: SonarReader = {
  getGate: async () => ({ status: "passed", conditions: [] }),
  waitForGate: async () => ({ status: "passed", conditions: [] }),
  getIssues: async () => [],
} as unknown as SonarReader;

function pipelineFor(dir: string, fixtures: FixturePr[], overrides: Partial<PipelineDeps> = {}): PipelineDeps {
  const byPr = new Map(fixtures.map((item) => [item.meta.pr, item]));
  return {
    github: {
      getDiff: async (pr) => byPr.get(pr)?.diff ?? "",
      getIssue: async () => null,
    },
    ledger: Ledger.open(join(dir, "ledger.json")),
    verdictsDir: join(dir, "verdicts"),
    fixtureIssues: new Map(fixtures.filter((item) => item.meta.issue).map((item) => [item.meta.issue!.number, item.meta.issue!])),
    verify: async (job) => fakeVerify(byPr.get(job.pr), job),
    // The real salvager; git and Tirion fail, so a candidate ends "salvageable" without a branch.
    salvage: (input) =>
      salvagePr(input, {
        sonar,
        run: async () => ({ code: 1, stdout: "", stderr: "fake git: offline", timedOut: false }),
        tirion: async () => ({ ok: false, code: 1, timedOut: false, answer: "", log: "", durationMs: 0 }),
        settings: { push: false },
      }),
    ...overrides,
  };
}

function pullsFor(fixtures: FixturePr[]): PullSummary[] {
  return fixtures.map((item) => ({
    number: item.meta.pr,
    title: item.meta.title,
    body: item.meta.body,
    author: "fixture",
    headRef: item.meta.branch,
    headSha: "sha",
    baseRef: "main",
    draft: false,
    createdAt: "",
  }));
}

test("unwrapStepInput reads the first input and Omega's tool result envelope", () => {
  const state = { job: { pr: 1 }, body: "", verdict: { pr: 1, verdict: "good", evidence: [] } };
  assert.deepEqual(unwrapStepInput({ ...state, callId: "c1" }), state);
  assert.deepEqual(unwrapStepInput({ id: "x", ok: true, content: { ...state, callId: "c2" }, callId: "c3" }), state);
  assert.throws(() => unwrapStepInput({ ok: true, content: "nope" }), /no PR state/);
  assert.throws(() => unwrapStepInput(null), /no PR state/);
});

test("small helpers", () => {
  assert.equal(threadId(7), "pr-7");
  assert.equal(verdictPath("verdicts", 7), join("verdicts", "pr-07.json"));
  assert.equal(verdictPath("verdicts", 107), join("verdicts", "pr-107.json"));
  assert.equal(buildPrWorkflow(pipelineFor(".", [])).workflow.nodes.length >= 6, true);
});

test("night shift on all 40 fixtures through the Omega workflow scores 40/40 against the answer key", async () => {
  const dir = tempDir();
  try {
    const fixtures = loadFixturePrs();
    const lines: string[] = [];
    const pipeline = pipelineFor(dir, fixtures, { log: (line) => lines.push(line) });
    const pulls = pullsFor(fixtures);
    const summary = await runNightShift(
      { hours: 1, everyMinutes: 5, once: true, maxAttempts: 3 },
      {
        github: { listOpenPulls: async () => pulls, getPull: async (pr) => pulls[pr - 1]! },
        pipeline,
        runtime: createOmegaRuntime(join(dir, "omega", "runs.json")),
        log: (line) => lines.push(line),
      },
    );
    assert.equal(summary.outcomes.length, 40);
    assert.ok(summary.outcomes.every((outcome) => outcome.status === "done"));
    assert.equal(summary.stoppedBy, "once");

    const verdicts = await loadVerdictsFromDir(join(dir, "verdicts"));
    const score = scoreVerdicts(verdicts, await loadAnswerKey("fixtures/answer-key.json"));
    const misses = score.entries.filter((entry) => !entry.matched).map((entry) => `${entry.key}: ${entry.reason}`);
    assert.deepEqual(misses, []);
    assert.equal(score.matched, 40);

    // Evidence from every agent made it into the verdict files.
    const pr2 = JSON.parse(readFileSync(verdictPath(join(dir, "verdicts"), 2), "utf8"));
    assert.equal(pr2.duplicateOf, 1);
    const pr37 = JSON.parse(readFileSync(verdictPath(join(dir, "verdicts"), 37), "utf8"));
    assert.ok(pr37.evidence.some((line: string) => /salvage failed/.test(line)), pr37.evidence.join(" | "));
    const pr17 = JSON.parse(readFileSync(verdictPath(join(dir, "verdicts"), 17), "utf8"));
    assert.equal(pr17.issueMatch, "no");

    // The ledger and the Omega store are on disk; every step was logged once per PR.
    const ledger = Ledger.open(join(dir, "ledger.json"));
    assert.equal(ledger.summary().done, 40);
    assert.deepEqual(ledger.get(33)?.steps, ["fetch", "dedup", "verify", "cheatCheck", "salvage"]);
    assert.ok(existsSync(join(dir, "omega", "runs.json")));
    assert.equal(lines.filter((line) => line.startsWith("PR #33: verify done")).length, 1);

    // A second tick finds nothing new.
    const again = await runNightShift(
      { hours: 1, everyMinutes: 5, once: true, maxAttempts: 3 },
      { github: { listOpenPulls: async () => pulls, getPull: async (pr) => pulls[pr - 1]! }, pipeline: { ...pipeline, ledger }, runtime: createOmegaRuntime(join(dir, "omega", "runs.json")), log: () => {} },
    );
    assert.equal(again.outcomes.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failing PR is retried, then gets a needs_human verdict", async () => {
  const dir = tempDir();
  try {
    const fixtures = loadFixturePrs().filter((item) => item.meta.pr === 33);
    let calls = 0;
    const pipeline = pipelineFor(dir, fixtures, {
      verify: async () => {
        calls += 1;
        throw new Error("runner disk full");
      },
    });
    const runtime = createOmegaRuntime(join(dir, "omega", "runs.json"));
    const job: PrJob = { pr: 33, title: "t" };
    const first = await runPr(job, "", pipeline, runtime, undefined, 2);
    assert.equal(first.status, "failed");
    assert.match(first.error ?? "", /runner disk full/);
    assert.equal(pipeline.ledger.get(33)?.status, "failed");
    const second = await runPr(job, "", pipeline, runtime, undefined, 2);
    assert.equal(second.status, "gave_up");
    assert.equal(second.verdict?.verdict, "needs_human");
    assert.equal(calls, 2);
    const saved = JSON.parse(readFileSync(verdictPath(join(dir, "verdicts"), 33), "utf8"));
    assert.match(saved.evidence[0], /gave up after 2 attempts: .*runner disk full/);
    assert.ok(pipeline.ledger.isDone(33));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runNightShift: resumes interrupted PRs first, notes failures, stops on signal", async () => {
  const dir = tempDir();
  try {
    const fixtures = loadFixturePrs().filter((item) => [33, 34].includes(item.meta.pr));
    const pulls = pullsFor(fixtures);
    const notes: string[] = [];
    const lines: string[] = [];
    let stop = false;
    const pipeline = pipelineFor(dir, fixtures, {
      log: (line) => lines.push(line),
      verify: async (job) => {
        if (job.pr === 34) throw new Error("flaky");
        return fakeVerify(fixtures[0], job);
      },
    });
    // PR 33 was cut off after dedup in an earlier run that left no Omega checkpoint behind.
    pipeline.ledger.start({ pr: 33, title: "t" });
    pipeline.ledger.checkpoint(33, "fetch", { pr: 33, verdict: "good", evidence: [] });
    let ticks = 0;
    const summary = await runNightShift(
      { hours: 1, everyMinutes: 5, once: false, maxAttempts: 3 },
      {
        github: {
          listOpenPulls: async () => {
            ticks += 1;
            if (ticks === 2) throw new Error("GitHub 502");
            return pulls;
          },
          getPull: async () => {
            throw new Error("offline");
          },
        },
        pipeline,
        runtime: createOmegaRuntime(join(dir, "omega", "runs.json")),
        note: (line) => notes.push(line),
        log: (line) => lines.push(line),
        sleep: async () => {
          if (ticks >= 2) stop = true;
        },
        stopping: () => stop,
      },
    );
    assert.deepEqual(summary.resumed, [33]);
    assert.equal(summary.stoppedBy, "signal");
    assert.equal(summary.ticks, 2);
    assert.ok(pipeline.ledger.isDone(33));
    assert.ok(lines.some((line) => /PR #33: could not re-read the PR body: offline/.test(line)));
    assert.ok(lines.some((line) => /PR #33: resuming after fetch/.test(line)));
    assert.ok(notes.some((line) => /PR #34: run failed, will retry: .*flaky/.test(line)), notes.join("\n"));
    assert.ok(notes.some((line) => /tick 2 failed: GitHub 502/.test(line)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runNightShift ends at the deadline", async () => {
  const dir = tempDir();
  try {
    let clock = 0;
    const summary = await runNightShift(
      { hours: 1, everyMinutes: 30, once: false, maxAttempts: 3 },
      {
        github: { listOpenPulls: async () => [], getPull: async () => { throw new Error("none"); } },
        pipeline: pipelineFor(dir, []),
        runtime: createOmegaRuntime(join(dir, "omega", "runs.json")),
        log: () => {},
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        beforeTick: async () => {},
      },
    );
    assert.equal(summary.stoppedBy, "deadline");
    assert.equal(summary.ticks, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseArgs", () => {
  assert.deepEqual(parseArgs([]), {
    hours: 6,
    every: 5,
    once: false,
    dryRun: false,
    report: true,
    ledger: "state/ledger.json",
    store: "state/omega/runs.json",
    maxAttempts: 3,
  });
  const args = parseArgs(["--hours", "0.5", "--every", "1", "--once", "--dry-run", "--no-report", "--ledger", "l.json", "--store", "s.json", "--max-attempts", "2"]);
  assert.equal(args.hours, 0.5);
  assert.equal(args.every, 1);
  assert.ok(args.once && args.dryRun && !args.report);
  assert.equal(args.ledger, "l.json");
  assert.equal(args.store, "s.json");
  assert.equal(args.maxAttempts, 2);
  assert.throws(() => parseArgs(["--hours"]), /number/);
  assert.throws(() => parseArgs(["--hours", "-1"]), /number/);
  assert.throws(() => parseArgs(["--bogus"]), /Unknown option/);
});
