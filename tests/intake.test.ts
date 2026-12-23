import { test } from "node:test";
import assert from "node:assert/strict";
import { intake, toJob } from "../src/agents/intake.ts";
import { Ledger } from "../src/ledger.ts";
import type { PullSummary } from "../src/tools/github.ts";

const pull = (number: number, extra: Partial<PullSummary> = {}): PullSummary => ({
  number,
  title: `PR ${number}`,
  body: "",
  author: "bot",
  headRef: `fixture/pr-${number}`,
  headSha: "sha",
  baseRef: "main",
  draft: false,
  createdAt: "",
  ...extra,
});

test("toJob copies the PR and finds the linked issue", () => {
  assert.deepEqual(toJob(pull(17, { title: "Fixes #101: tests", body: "Fixes #101." }), "me/calc"), {
    pr: 17,
    title: "Fixes #101: tests",
    author: "bot",
    headRef: "fixture/pr-17",
    headSha: "sha",
    baseRef: "main",
    repo: "me/calc",
    issue: 101,
  });
  assert.equal(toJob(pull(1)).issue, undefined);
  assert.equal(toJob(pull(1)).repo, undefined);
});

test("intake: new PRs oldest first; skips done, ours, drafts, other bases and given-up PRs", async () => {
  const ledger = Ledger.inMemory();
  ledger.start({ pr: 1 });
  ledger.finish(1, { pr: 1, verdict: "good", evidence: [] });
  ledger.start({ pr: 6 });
  ledger.fail(6, "x");
  ledger.start({ pr: 7 });
  ledger.fail(7, "x");
  ledger.start({ pr: 7 });
  ledger.fail(7, "x");
  ledger.start({ pr: 7 });
  ledger.fail(7, "x");
  ledger.start({ pr: 8 }); // interrupted: picked up again

  const github = {
    listOpenPulls: async () => [
      pull(8),
      pull(5, { baseRef: "dev" }),
      pull(4, { draft: true }),
      pull(3, { headRef: "salvage/pr-37" }),
      pull(2, { body: "hello" }),
      pull(1),
      pull(6),
      pull(7),
    ],
  };
  const result = await intake(github, ledger, { baseBranch: "main" });
  assert.deepEqual(result.jobs.map((job) => job.pr), [2, 6, 8]);
  assert.equal(result.bodies.get(2), "hello");
  assert.deepEqual(result.skipped, [
    { pr: 3, reason: "head salvage/pr-37 is ours" },
    { pr: 4, reason: "draft" },
    { pr: 5, reason: "targets dev, not main" },
    { pr: 7, reason: "gave up after 3 attempts" },
  ]);
});

test("intake options: drafts allowed, custom prefixes, no base filter", async () => {
  const github = { listOpenPulls: async () => [pull(1, { draft: true }), pull(2, { headRef: "bot/x" }), pull(3, { baseRef: "dev" })] };
  const result = await intake(github, Ledger.inMemory(), { skipDrafts: false, ignoreHeadPrefixes: ["bot/"], repo: "me/calc" });
  assert.deepEqual(result.jobs.map((job) => job.pr), [1, 3]);
  assert.equal(result.jobs[0]?.repo, "me/calc");
});
