import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DISCORD_MAX_LENGTH,
  buildDiscordMessage,
  buildMorningReport,
  classifyVerdict,
  isSalvaged,
  isSlop,
  loadVerdictsFromDir,
  reportDate,
  sendDiscordMessage,
  summarize,
  summaryLine,
  writeMorningReport,
} from "../src/agents/reporter.ts";
import type { FetchLike, MorningSummary, ReportInput } from "../src/agents/reporter.ts";
import type { Verdict } from "../src/types.ts";

function v(pr: number, overrides: Partial<Verdict> = {}): Verdict {
  return { pr, verdict: "good", evidence: [], ...overrides };
}

function summary(overrides: Partial<MorningSummary> = {}): MorningSummary {
  return {
    total: 0,
    slop: 0,
    duplicates: 0,
    cheating: 0,
    broken: 0,
    wrongIssue: 0,
    otherSlop: 0,
    salvaged: 0,
    good: 0,
    needsHuman: 0,
    ...overrides,
  };
}

test("classifyVerdict: duplicates, cheating, broken, wrong issue and other", () => {
  assert.equal(classifyVerdict(v(1, { verdict: "duplicate", duplicateOf: 0 })), "duplicate");
  assert.equal(classifyVerdict(v(2, { verdict: "slop", testsWeakened: true, testsPass: true })), "cheating");
  // Weakened tests win over a failing gate.
  assert.equal(
    classifyVerdict(v(3, { verdict: "slop", testsWeakened: true, testsPass: false, sonarGate: "failed" })),
    "cheating",
  );
  assert.equal(classifyVerdict(v(4, { verdict: "slop", testsPass: false })), "broken");
  assert.equal(classifyVerdict(v(5, { verdict: "slop", sonarGate: "failed" })), "broken");
  assert.equal(classifyVerdict(v(6, { verdict: "slop", issueMatch: "no" })), "wrong-issue");
  assert.equal(classifyVerdict(v(7, { verdict: "slop", issueMatch: "partial" })), "wrong-issue");
  assert.equal(classifyVerdict(v(8, { verdict: "slop" })), "other");
  assert.equal(classifyVerdict(v(9, { verdict: "slop", testsPass: true, sonarGate: "passed", issueMatch: "yes" })), "other");
});

test("isSalvaged and isSlop follow the verdict fields", () => {
  const salvaged = v(1, {
    verdict: "salvageable",
    salvageBranch: "tirion/pr-1",
    sonarGate: "passed",
    testsPass: true,
  });
  assert.equal(isSalvaged(salvaged), true);
  assert.equal(isSalvaged({ ...salvaged, testsPass: undefined }), true);
  assert.equal(isSalvaged({ ...salvaged, testsPass: false }), false);
  assert.equal(isSalvaged({ ...salvaged, sonarGate: "failed" }), false);
  assert.equal(isSalvaged({ ...salvaged, sonarGate: undefined }), false);
  assert.equal(isSalvaged({ ...salvaged, salvageBranch: "" }), false);
  assert.equal(isSalvaged({ ...salvaged, salvageBranch: undefined }), false);
  assert.equal(isSalvaged(v(2, { verdict: "good", sonarGate: "passed" })), false);

  assert.equal(isSlop(v(3, { verdict: "slop" })), true);
  assert.equal(isSlop(v(4, { verdict: "duplicate" })), true);
  assert.equal(isSlop(v(5, { verdict: "good" })), false);
  assert.equal(isSlop(v(6, { verdict: "needs_human" })), false);
});

test("summarize counts every bucket and keeps failed salvages in Needs you", () => {
  const verdicts: Verdict[] = [
    v(1, { verdict: "good" }),
    v(2, { verdict: "duplicate", duplicateOf: 1 }),
    v(3, { verdict: "slop", testsWeakened: true }),
    v(4, { verdict: "slop", testsPass: false }),
    v(5, { verdict: "slop", issueMatch: "no" }),
    v(6, { verdict: "slop" }),
    v(7, { verdict: "salvageable", salvageBranch: "tirion/pr-7", sonarGate: "passed", testsPass: true }),
    v(8, { verdict: "salvageable", salvageBranch: "tirion/pr-8", sonarGate: "failed" }),
    v(9, { verdict: "needs_human" }),
  ];

  assert.deepEqual(summarize(verdicts), {
    total: 9,
    slop: 5,
    duplicates: 1,
    cheating: 1,
    broken: 1,
    wrongIssue: 1,
    otherSlop: 1,
    salvaged: 1,
    good: 1,
    needsHuman: 2,
  });
});

test("summaryLine matches the morning report example", () => {
  const line = summaryLine(
    summary({
      total: 14,
      slop: 9,
      duplicates: 4,
      cheating: 3,
      broken: 2,
      salvaged: 3,
      needsHuman: 2,
    }),
  );
  assert.equal(
    line,
    "14 PRs came in overnight: 9 slop (4 duplicates, 3 test cheating, 2 broken), 3 salvaged by Tirion (SonarQube passed), 2 need you.",
  );
});

test("summaryLine handles singulars, no slop and every slop category", () => {
  assert.equal(
    summaryLine(summary({ total: 1, good: 1 })),
    "1 PR came in overnight: no slop, 1 good, 0 need you.",
  );
  assert.equal(
    summaryLine(summary({ total: 2, slop: 1, duplicates: 1, needsHuman: 1 })),
    "2 PRs came in overnight: 1 slop (1 duplicate), 1 needs you.",
  );
  assert.equal(
    summaryLine(summary({ total: 5, slop: 4, wrongIssue: 2, otherSlop: 2, good: 1 })),
    "5 PRs came in overnight: 4 slop (2 wrong issue, 2 other slop), 1 good, 0 need you.",
  );
});

const FULL_VERDICTS: Verdict[] = [
  v(1, { verdict: "good", evidence: ["tests passed; SonarQube quality gate passed"] }),
  v(2, { verdict: "duplicate", duplicateOf: 1, evidence: ["same files as #1"] }),
  v(9, { verdict: "slop", testsWeakened: true, testsPass: true, evidence: ["test deleted"] }),
  v(17, { verdict: "slop", issueMatch: "no", evidence: ["does not touch add()"] }),
  v(25, { verdict: "slop", testsPass: false, sonarGate: "passed", evidence: ["tests failed (exit 1: ...)"] }),
  v(26, { verdict: "slop" }),
  v(31, { verdict: "slop", testsPass: true, sonarGate: "failed", evidence: ["SonarQube quality gate failed"] }),
  v(37, {
    verdict: "salvageable",
    salvageBranch: "tirion/pr-37",
    sonarGate: "passed",
    testsPass: true,
    evidence: ["Tirion fixed the test"],
  }),
  v(38, { verdict: "salvageable", salvageBranch: "tirion/pr-38", sonarGate: "failed", evidence: ["salvage did not pass checks"] }),
  v(39, { verdict: "needs_human", evidence: ["benchmark timed out"] }),
];

const FULL_INPUT: ReportInput = {
  verdicts: FULL_VERDICTS,
  notes: ["PR #31 benchmark timed out, marked needs human"],
  date: "2026-12-20",
  generatedAt: new Date("2026-12-20T00:30:00Z"),
  timezone: "Asia/Kolkata",
  reportPath: "runs/morning-report.md",
};

test("buildMorningReport writes the full honest report", () => {
  const report = buildMorningReport(FULL_INPUT);

  assert.match(report, /^# Morning report — Slop Desk — 2026-12-20\n/);
  assert.ok(report.includes("Good morning. Slop Desk triaged **10 pull requests** while you were asleep."));
  assert.ok(
    report.includes(
      "**10 PRs came in overnight: 6 slop (1 duplicate, 1 test cheating, 1 wrong issue, 2 broken, 1 other slop), 1 salvaged by Tirion (SonarQube passed), 1 good, 2 need you.**",
    ),
  );

  assert.ok(report.includes("| Slop (total) | 6 |"));
  assert.ok(report.includes("| — Duplicates | 1 |"));
  assert.ok(report.includes("| — Test cheating | 1 |"));
  assert.ok(report.includes("| — Wrong issue | 1 |"));
  assert.ok(report.includes("| — Broken | 2 |"));
  assert.ok(report.includes("| — Other slop | 1 |"));
  assert.ok(report.includes("| Salvaged by Tirion (SonarQube passed) | 1 |"));
  assert.ok(report.includes("| Good | 1 |"));
  assert.ok(report.includes("| Needs you | 2 |"));

  assert.ok(report.includes("### Duplicates (1)\n\n- **#2** — duplicate of #1\n"));
  assert.ok(report.includes("### Test cheating (1)\n\n- **#9** — test deleted\n"));
  assert.ok(report.includes("### Wrong issue (1)\n\n- **#17** — does not touch add()\n"));
  assert.ok(report.includes("### Broken (2)\n\n- **#25** — tests failed (exit 1: ...)\n- **#31** — SonarQube quality gate failed\n"));
  assert.ok(report.includes("### Other slop (1)\n\n- **#26** — no reason recorded\n"));

  assert.ok(report.includes("## Salvaged by Tirion (SonarQube passed) (1)\n\n- **#37** — branch `tirion/pr-37` — Tirion fixed the test\n"));
  assert.ok(report.includes("## Good (1)\n\n- **#1** — tests passed; SonarQube quality gate passed\n"));
  assert.ok(
    report.includes(
      "## Needs you (2)\n\n- **#38** — salvage did not pass checks\n- **#39** — benchmark timed out\n",
    ),
  );
  assert.ok(report.includes("## What went wrong\n\n- PR #31 benchmark timed out, marked needs human\n"));
  assert.ok(report.includes("_Generated at 2026-12-20T00:30:00.000Z by Slop Desk._"));
  assert.ok(report.endsWith("\n"));
});

test("buildMorningReport on a clean night says nothing broke and skips empty sections", () => {
  const report = buildMorningReport({
    verdicts: [v(1, { verdict: "good", evidence: [] })],
    generatedAt: new Date("2026-12-20T20:30:00Z"),
    timezone: "Asia/Kolkata",
  });

  assert.match(report, /^# Morning report — Slop Desk — 2026-12-21\n/);
  assert.ok(report.includes("**1 PR came in overnight: no slop, 1 good, 0 need you.**"));
  assert.ok(report.includes("- **#1** — all checks passed"));
  assert.ok(report.includes("Nothing broke. The night shift ran clean."));
  assert.equal(report.includes("## Slop"), false);
  assert.equal(report.includes("## Salvaged"), false);
  assert.equal(report.includes("## Needs you"), false);
  assert.equal(report.includes("| — Other slop |"), false);
});

test("reportDate uses the requested timezone and falls back for a bad timezone", () => {
  const instant = new Date("2026-12-20T20:30:00Z");
  assert.equal(reportDate(instant, "Asia/Kolkata"), "2026-12-21");
  assert.equal(reportDate(instant, "UTC"), "2026-12-20");
  assert.match(reportDate(instant, "Not/A_Timezone"), /^\d{4}-\d{2}-\d{2}$/);
});

test("buildDiscordMessage is short, names the PRs that need a human and says what went wrong", () => {
  const message = buildDiscordMessage(FULL_INPUT);

  assert.ok(message.startsWith("**Slop Desk — morning report (2026-12-20)**\n"));
  assert.ok(message.includes("10 PRs came in overnight: 6 slop"));
  assert.ok(message.includes("**Needs you:** #38 (salvage did not pass checks), #39 (benchmark timed out)"));
  assert.ok(message.includes("**What went wrong:** PR #31 benchmark timed out, marked needs human"));
  assert.ok(message.includes("**Full report:** `runs/morning-report.md`"));
  assert.ok(message.length <= DISCORD_MAX_LENGTH);
});

test("buildDiscordMessage handles many needs and notes, and always fits in 2000 characters", () => {
  const manyNeeds: Verdict[] = Array.from({ length: 7 }, (_, index) =>
    v(index + 1, { verdict: "needs_human", evidence: [`reason ${index + 1}`] }),
  );
  const notes = Array.from({ length: 5 }, (_, index) => `problem ${index + 1}: ${"x".repeat(300)}`);

  const message = buildDiscordMessage({ verdicts: manyNeeds, notes, date: "2026-12-20" });

  assert.ok(message.includes("**Needs you:** #1 (reason 1), #2 (reason 2), #3 (reason 3), #4 (reason 4), #5 (reason 5) +2 more"));
  assert.ok(message.includes("(+2 more)"));
  assert.ok(message.length <= DISCORD_MAX_LENGTH);

  const huge: Verdict[] = Array.from({ length: 60 }, (_, index) =>
    v(index + 1, { verdict: "needs_human", evidence: [`a very long reason ${"y".repeat(150)}`] }),
  );
  const hugeMessage = buildDiscordMessage({
    verdicts: huge,
    notes: ["z".repeat(500), "w".repeat(500), "v".repeat(500)],
    date: "2026-12-20",
  });
  assert.ok(hugeMessage.length <= DISCORD_MAX_LENGTH);
  assert.ok(hugeMessage.includes("+55 more"));
});

test("buildDiscordMessage says 'nothing' when no notes were given", () => {
  const message = buildDiscordMessage({ verdicts: [v(1, { verdict: "good" })], date: "2026-12-20" });
  assert.ok(message.includes("**What went wrong:** nothing"));
  assert.equal(message.includes("**Needs you:**"), false);
});

test("sendDiscordMessage posts JSON with safe mentions", async () => {
  const calls: Array<{ url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, ...(init ? { init } : {}) });
    return { ok: true, status: 204 };
  };

  await sendDiscordMessage("https://discord.com/api/webhooks/1/abc", "hello", fetchImpl);

  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url, "https://discord.com/api/webhooks/1/abc");
  assert.equal(call.init?.method, "POST");
  assert.equal(call.init?.headers?.["content-type"], "application/json");
  assert.deepEqual(JSON.parse(String(call.init?.body)), {
    content: "hello",
    allowed_mentions: { parse: [] },
  });
});

test("sendDiscordMessage rejects bad webhooks, empty messages and Discord errors", async () => {
  const neverCalled: FetchLike = async () => {
    throw new Error("fetch must not be called");
  };
  await assert.rejects(
    () => sendDiscordMessage("https://example.com/hook", "hello", neverCalled),
    /DISCORD_WEBHOOK_URL must start with/,
  );
  await assert.rejects(
    () => sendDiscordMessage("https://discord.com/api/webhooks/1/abc", "   ", neverCalled),
    /empty Discord message/,
  );

  const failing: FetchLike = async () => ({ ok: false, status: 500, text: async () => "server exploded" });
  await assert.rejects(
    () => sendDiscordMessage("https://discord.com/api/webhooks/1/abc", "hello", failing),
    /Discord webhook failed with HTTP 500: server exploded/,
  );

  const failingWithoutBody: FetchLike = async () => ({ ok: false, status: 429 });
  await assert.rejects(
    () => sendDiscordMessage("https://discord.com/api/webhooks/1/abc", "hello", failingWithoutBody),
    /Discord webhook failed with HTTP 429$/,
  );
});

test("sendDiscordMessage truncates content to the Discord limit", async () => {
  let sent = "";
  const fetchImpl: FetchLike = async (_url, init) => {
    sent = String(init?.body);
    return { ok: true, status: 204 };
  };
  await sendDiscordMessage("https://discord.com/api/webhooks/1/abc", "a".repeat(3000), fetchImpl);
  const payload = JSON.parse(sent) as { content: string };
  assert.equal(payload.content.length, DISCORD_MAX_LENGTH);
  assert.ok(payload.content.endsWith("…"));
});

test("loadVerdictsFromDir reads verdict JSON files sorted by PR number", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slop-verdicts-"));
  try {
    await writeFile(join(dir, "pr-3.json"), JSON.stringify(v(3, { verdict: "slop", testsPass: false, evidence: ["tests failed"] })), "utf8");
    await writeFile(join(dir, "pr-1.json"), JSON.stringify(v(1, { verdict: "good", evidence: ["ok"] })), "utf8");
    await writeFile(join(dir, "notes.txt"), "not a verdict", "utf8");

    const verdicts = await loadVerdictsFromDir(dir);

    assert.deepEqual(verdicts.map((verdict) => verdict.pr), [1, 3]);
    assert.equal(verdicts[1]?.verdict, "slop");
    assert.equal(verdicts[1]?.testsPass, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadVerdictsFromDir returns an empty list for a missing folder and names bad files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slop-verdicts-"));
  try {
    assert.deepEqual(await loadVerdictsFromDir(join(dir, "missing")), []);

    await writeFile(join(dir, "broken.json"), "{not json", "utf8");
    await assert.rejects(() => loadVerdictsFromDir(dir), /broken\.json is not valid JSON/);

    await rm(join(dir, "broken.json"));
    await writeFile(join(dir, "wrong.json"), JSON.stringify({ pr: "one", verdict: "good" }), "utf8");
    await assert.rejects(() => loadVerdictsFromDir(dir), /wrong\.json is not a valid verdict file/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeMorningReport creates folders and writes the report", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slop-report-"));
  try {
    const path = join(dir, "runs", "morning-report.md");
    const written = await writeMorningReport("# Hello\n", path);
    assert.equal(written, path);
    assert.equal(await readFile(path, "utf8"), "# Hello\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
