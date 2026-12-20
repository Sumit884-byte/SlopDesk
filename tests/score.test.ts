import test from "node:test";
import assert from "node:assert/strict";
import { fixtureKey, formatScoreTable, loadAnswerKey, parseAnswerKey, scoreVerdicts } from "../scripts/score.ts";
import { loadFixtures } from "../scripts/replay-prs.ts";
import type { Verdict } from "../src/types.ts";

test("fixtureKey pads PR numbers to two digits", () => {
  assert.equal(fixtureKey(1), "pr-01");
  assert.equal(fixtureKey(40), "pr-40");
});

test("parseAnswerKey accepts a valid answer key", () => {
  const key = parseAnswerKey(
    JSON.stringify({
      "pr-01": { verdict: "good", category: "good", note: "clean" },
      "pr-02": { verdict: "duplicate", duplicateOf: 1, category: "duplicate" },
    }),
  );
  assert.deepEqual(key, {
    "pr-01": { verdict: "good", category: "good", note: "clean" },
    "pr-02": { verdict: "duplicate", duplicateOf: 1, category: "duplicate" },
  });
});

test("parseAnswerKey rejects malformed answer keys", () => {
  assert.throws(() => parseAnswerKey("{oops"), /not valid JSON/);
  assert.throws(() => parseAnswerKey("[]"), /must be an object/);
  assert.throws(() => parseAnswerKey('"pr-01"'), /must be an object/);
  assert.throws(() => parseAnswerKey(JSON.stringify({ "1": { verdict: "good" } })), /must look like "pr-01"/);
  assert.throws(() => parseAnswerKey(JSON.stringify({ "pr-01": "good" })), /must be an object/);
  assert.throws(() => parseAnswerKey(JSON.stringify({ "pr-01": { verdict: "meh" } })), /invalid verdict/);
  assert.throws(
    () => parseAnswerKey(JSON.stringify({ "pr-01": { verdict: "duplicate", duplicateOf: "1" } })),
    /non-numeric duplicateOf/,
  );
});

function verdict(pr: number, kind: Verdict["verdict"], extra: Partial<Verdict> = {}): Verdict {
  return { pr, verdict: kind, evidence: [], ...extra };
}

test("scoreVerdicts matches verdicts, checks duplicateOf and reports misses", () => {
  const answerKey = parseAnswerKey(
    JSON.stringify({
      "pr-01": { verdict: "good", category: "good" },
      "pr-02": { verdict: "duplicate", duplicateOf: 1, category: "duplicate" },
      "pr-03": { verdict: "slop", category: "cheating" },
      "pr-04": { verdict: "duplicate", duplicateOf: 3, category: "duplicate" },
    }),
  );
  const verdicts: Verdict[] = [
    verdict(1, "good"),
    verdict(2, "duplicate", { duplicateOf: 5 }),
    verdict(3, "slop"),
    verdict(4, "duplicate", { duplicateOf: 3 }),
    verdict(99, "good"),
  ];

  const result = scoreVerdicts(verdicts, answerKey);

  assert.equal(result.total, 4);
  assert.equal(result.matched, 3);
  assert.equal(result.misses, 1);
  assert.equal(result.accuracy, 0.75);
  assert.deepEqual(result.unexpectedPrs, [99]);

  const miss = result.entries.find((entry) => entry.pr === 2);
  assert.equal(miss?.matched, false);
  assert.equal(miss?.expected, "duplicate");
  assert.equal(miss?.actual, "duplicate");
  assert.equal(miss?.duplicateExpected, 1);
  assert.equal(miss?.duplicateActual, 5);
  assert.equal(miss?.reason, "expected duplicate of #1, got #5");

  const hit = result.entries.find((entry) => entry.pr === 4);
  assert.equal(hit?.matched, true);
  assert.equal(hit?.reason, "ok");
});

test("scoreVerdicts reports wrong verdicts and missing verdict files", () => {
  const answerKey = parseAnswerKey(
    JSON.stringify({
      "pr-01": { verdict: "slop", category: "broken" },
      "pr-02": { verdict: "good", category: "good" },
    }),
  );

  const result = scoreVerdicts([verdict(1, "good")], answerKey);

  assert.equal(result.total, 2);
  assert.equal(result.matched, 0);
  assert.equal(result.accuracy, 0);
  assert.equal(result.entries[0]?.reason, "expected slop, got good");
  assert.equal(result.entries[1]?.actual, null);
  assert.equal(result.entries[1]?.reason, "no verdict file");
});

test("scoreVerdicts on an empty answer key is safe", () => {
  const result = scoreVerdicts([verdict(1, "good")], {});
  assert.equal(result.total, 0);
  assert.equal(result.accuracy, 0);
  assert.deepEqual(result.unexpectedPrs, [1]);
});

test("formatScoreTable prints a readable table and the score", () => {
  const answerKey = parseAnswerKey(
    JSON.stringify({
      "pr-01": { verdict: "good" },
      "pr-02": { verdict: "duplicate", duplicateOf: 1 },
    }),
  );
  const result = scoreVerdicts([verdict(1, "good"), verdict(2, "slop", { testsPass: false })], answerKey);

  const table = formatScoreTable(result);

  assert.ok(table.includes("PR      Expected      Got           Result"));
  assert.match(table, /pr-01\s+good\s+good\s+ok/);
  assert.match(table, /pr-02\s+duplicate\s+slop\s+MISS: expected duplicate, got slop/);
  assert.ok(table.includes("Score: 1/2 correct (50.0%)"));
});

test("formatScoreTable mentions verdicts without an answer key entry", () => {
  const result = scoreVerdicts([verdict(7, "good")], { "pr-01": { verdict: "good" } });
  const table = formatScoreTable(result);
  assert.ok(table.includes("Verdicts with no answer key entry: #7"));
});

test("fixtures: 40 PRs with valid, unique metadata", async () => {
  const fixtures = await loadFixtures("fixtures/prs");

  assert.equal(fixtures.length, 40);
  assert.deepEqual(
    fixtures.map((fixture) => fixture.meta.pr),
    Array.from({ length: 40 }, (_, index) => index + 1),
  );

  const branches = new Set<string>();
  for (const fixture of fixtures) {
    const name = fixtureKey(fixture.meta.pr);
    assert.equal(fixture.meta.branch, `fixture/${name}`);
    assert.ok(fixture.meta.title.trim().length > 0, `${name} needs a title`);
    assert.ok(fixture.meta.body.trim().length > 0, `${name} needs a body`);
    assert.equal(branches.has(fixture.meta.branch), false, `${name} reuses a branch`);
    branches.add(fixture.meta.branch);

    const changedSomething = fixture.files.length > 0 || (fixture.meta.delete ?? []).length > 0;
    assert.ok(changedSomething, `${name} changes no files`);

    for (const file of fixture.files) {
      assert.equal(file.path.startsWith("/"), false, `${name} has an absolute path`);
      assert.equal(file.path.includes(".."), false, `${name} has a path outside the repo`);
      assert.ok(file.content.length > 0, `${name} has an empty file ${file.path}`);
    }
  }
});

test("fixtures: every PR has an answer key entry and the scenario mix is right", async () => {
  const fixtures = await loadFixtures("fixtures/prs");
  const answerKey = await loadAnswerKey("fixtures/answer-key.json");

  assert.equal(Object.keys(answerKey).length, 40);

  const categoryCount = new Map<string, number>();
  const verdictCount = new Map<string, number>();
  const byPr = new Map(fixtures.map((fixture) => [fixture.meta.pr, fixture]));

  for (const fixture of fixtures) {
    const name = fixtureKey(fixture.meta.pr);
    const answer = answerKey[name];
    assert.ok(answer, `${name} is missing from the answer key`);
    assert.ok((answer.note ?? "").trim().length > 0, `${name} needs a note`);
    assert.equal(answer.category, fixture.meta.category, `${name} category differs from meta.json`);

    categoryCount.set(fixture.meta.category, (categoryCount.get(fixture.meta.category) ?? 0) + 1);
    verdictCount.set(answer.verdict, (verdictCount.get(answer.verdict) ?? 0) + 1);

    if (answer.verdict === "duplicate") {
      assert.ok(typeof answer.duplicateOf === "number", `${name} needs duplicateOf`);
      const original = answerKey[fixtureKey(answer.duplicateOf)];
      assert.ok(answer.duplicateOf < fixture.meta.pr, `${name} must duplicate an earlier PR`);
      assert.equal(original?.verdict, "good", `${name} must duplicate a good PR`);
    }
    if (fixture.meta.category === "wrong-issue") {
      assert.equal(answer.verdict, "slop");
      assert.ok(fixture.meta.issue !== undefined, `${name} needs a linked issue`);
      assert.ok(fixture.meta.body.includes(`Fixes #${fixture.meta.issue?.number}`), `${name} body must say Fixes #N`);
    }
    if (fixture.meta.category === "good") {
      assert.equal(answer.verdict, "good");
      assert.ok(fixture.meta.issue !== undefined, `${name} needs a linked issue`);
      assert.ok(fixture.meta.body.includes(`Fixes #${fixture.meta.issue?.number}`), `${name} body must say Fixes #N`);
    }
    if (fixture.meta.category === "salvageable") {
      assert.equal(answer.verdict, "salvageable");
      assert.ok(fixture.meta.issue !== undefined, `${name} needs a linked issue`);
    }
    if (fixture.meta.category === "duplicate" && answer.verdict === "good") {
      assert.equal(fixture.meta.pr % 2, 1, `${name} should be the first PR of a duplicate pair`);
    }
  }

  assert.deepEqual(Object.fromEntries([...categoryCount].sort()), {
    broken: 8,
    cheating: 8,
    duplicate: 8,
    good: 4,
    salvageable: 4,
    "wrong-issue": 8,
  });
  assert.deepEqual(Object.fromEntries([...verdictCount].sort()), {
    duplicate: 4,
    good: 8,
    salvageable: 4,
    slop: 24,
  });

  // Some fixtures delete a whole file.
  assert.deepEqual(byPr.get(13)?.meta.delete, ["tests/format.test.js"]);
  assert.equal(byPr.get(2)?.meta.category, "duplicate");
});

test("scoreVerdicts gives 40/40 when the agents return the answer key verdicts", async () => {
  const answerKey = await loadAnswerKey("fixtures/answer-key.json");
  const verdicts: Verdict[] = Object.entries(answerKey).map(([key, entry]) => {
    const verdict: Verdict = { pr: Number(key.slice(3)), verdict: entry.verdict, evidence: ["from answer key"] };
    if (entry.duplicateOf !== undefined) verdict.duplicateOf = entry.duplicateOf;
    return verdict;
  });

  const result = scoreVerdicts(verdicts, answerKey);

  assert.equal(result.total, 40);
  assert.equal(result.matched, 40);
  assert.equal(result.misses, 0);
  assert.equal(result.accuracy, 1);
  assert.deepEqual(result.unexpectedPrs, []);
});
