// Test helper (Person 1): the real night shift loop and Omega workflow, with GitHub replaced by
// the fixture diffs and the verifier/salvager replaced by fakes (no network, no SonarQube).
// tests/pullThePlug.test.ts runs scripts/pull-the-plug.sh with NIGHT_CMD pointing here.
//
// Env: LEDGER, STORE, VERDICTS (paths), PRS (comma list, default 1,2,3), VERIFY_MS (fake
// verifier time, default 1500).

import { runNightShift } from "../../src/index.ts";
import { Ledger } from "../../src/ledger.ts";
import { createOmegaRuntime, type PipelineDeps } from "../../src/workflow.ts";
import type { PullSummary } from "../../src/tools/github.ts";
import { loadFixturePrs } from "./fixtureDiffs.ts";

const ledgerPath = process.env.LEDGER ?? "state/test-ledger.json";
const storePath = process.env.STORE ?? "state/test-omega/runs.json";
const verdictsDir = process.env.VERDICTS ?? "state/test-verdicts";
const wanted = new Set((process.env.PRS ?? "1,2,3").split(",").map((item) => Number(item.trim())));
const verifyMs = Number(process.env.VERIFY_MS ?? "1500");

const fixtures = loadFixturePrs().filter((item) => wanted.has(item.meta.pr));
const pulls: PullSummary[] = fixtures.map((item) => ({
  number: item.meta.pr,
  title: item.meta.title,
  body: item.meta.body,
  author: "fixture",
  headRef: item.meta.branch,
  headSha: "0".repeat(40),
  baseRef: "main",
  draft: false,
  createdAt: "2026-12-22T18:00:00Z",
}));
const diffs = new Map(fixtures.map((item) => [item.meta.pr, item.diff]));

const log = (line: string): void => {
  console.log(`${new Date().toISOString()} ${line}`);
};

let stop = false;
process.on("SIGTERM", () => {
  stop = true;
});

const pipeline: PipelineDeps = {
  github: {
    getDiff: async (pr) => diffs.get(pr) ?? "",
    getIssue: async () => null,
  },
  ledger: Ledger.open(ledgerPath),
  verdictsDir,
  log,
  verify: async (job) => {
    log(`fake verifier: PR #${job.pr}: running tests (${verifyMs} ms)`);
    await new Promise((done) => setTimeout(done, verifyMs));
    return {
      pr: job.pr,
      verdict: "good",
      testsPass: true,
      sonarGate: "passed",
      evidence: ["tests passed; SonarQube quality gate passed"],
      issues: [],
      testOutputTail: "",
      durationMs: verifyMs,
    };
  },
  salvage: async (input) => ({
    verdict: input.verdict,
    attempted: false,
    salvaged: false,
    assessment: { candidate: false, reason: "fake salvager" },
  }),
};

await runNightShift(
  { hours: 1, everyMinutes: 1, once: true, maxAttempts: 3 },
  {
    github: {
      listOpenPulls: async () => pulls,
      getPull: async (pr) => {
        const pull = pulls.find((item) => item.number === pr);
        if (!pull) throw new Error(`no fixture PR ${pr}`);
        return pull;
      },
    },
    pipeline,
    runtime: createOmegaRuntime(storePath),
    log,
    stopping: () => stop,
  },
);
