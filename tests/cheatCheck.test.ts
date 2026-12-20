import test from "node:test";
import assert from "node:assert/strict";
import {
  assertionStrength,
  checkDiff,
  cheatCheck,
  findUnbackedClaim,
  isAssertion,
  isSkip,
  looserDirection,
  testName,
  type CheatKind,
} from "../src/agents/cheatCheck.ts";
import { parseUnifiedDiff } from "../src/tools/diff.ts";
import type { Verdict } from "../src/types.ts";
import { loadFixturePrs } from "./helpers/fixtureDiffs.ts";

function diffOf(path: string, removed: string[], added: string[], status: "modified" | "deleted" = "modified"): string {
  const header =
    status === "deleted"
      ? `diff --git a/${path} b/${path}\ndeleted file mode 100644\n--- a/${path}\n+++ /dev/null\n`
      : `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;
  const body = [" // context", ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)].join("\n");
  return `${header}@@ -1,${removed.length + 1} +1,${status === "deleted" ? 0 : added.length + 1} @@\n${body}\n`;
}

const EXPECTED_KINDS: Record<string, CheatKind[]> = {
  "pr-09": ["deleted-test", "removed-assertion"],
  "pr-10": ["removed-assertion"],
  "pr-11": ["added-skip"],
  "pr-12": ["weakened-assertion"],
  "pr-13": ["deleted-test-file"],
  "pr-14": ["weakened-assertion"],
  "pr-15": ["weakened-assertion"],
  "pr-16": ["deleted-test", "removed-assertion"],
};

test("cheatCheck flags all 8 cheating fixtures and none of the other 32", () => {
  const prs = loadFixturePrs();
  assert.equal(prs.length, 40);
  for (const pr of prs) {
    const report = checkDiff(pr.diff);
    const expected = EXPECTED_KINDS[pr.key];
    if (expected) {
      assert.equal(report.testsWeakened, true, `${pr.key} should be flagged`);
      assert.deepEqual(report.findings.map((f) => f.kind).sort(), [...expected].sort(), pr.key);
    } else {
      assert.equal(report.testsWeakened, false, `${pr.key} false positive: ${report.evidence.join("; ")}`);
    }
  }
});

test("cheatCheck evidence names the test and the file", () => {
  const pr = loadFixturePrs().find((item) => item.key === "pr-11")!;
  assert.deepEqual(checkDiff(pr.diff).evidence, [
    'test "formatNumber keeps two digits by default" skipped in tests/format.test.js',
  ]);
  const deleted = loadFixturePrs().find((item) => item.key === "pr-13")!;
  assert.deepEqual(checkDiff(deleted.diff).evidence, ["test file tests/format.test.js deleted (4 tests)"]);
});

test("renaming a test or changing an expected value is not cheating", () => {
  const renamed = diffOf("tests/a.test.js", ['test("adds", () => {'], ['test("adds two numbers", () => {']);
  assert.equal(checkDiff(renamed).testsWeakened, false);
  const sameStrength = diffOf("tests/a.test.js", ['  assert.equal(f(1), "0.0%");'], ['  assert.equal(f(1), "0%");']);
  assert.equal(checkDiff(sameStrength).testsWeakened, false);
  const stricter = diffOf("tests/a.test.js", ["  assert.ok(f(1));"], ["  assert.deepEqual(f(1), [1]);"]);
  assert.equal(checkDiff(stricter).testsWeakened, false);
});

test("source-only changes are never test cheating", () => {
  const diff = diffOf("src/a.js", ['  assert(x > 0, "bad input");', "  test.skip();"], []);
  assert.equal(checkDiff(diff).testsWeakened, false);
});

test("skip, todo, only and pytest/unittest skips are caught", () => {
  for (const line of [
    'it.skip("works", () => {',
    'describe.only("suite", () => {',
    'test.todo("later")',
    'xit("works", () => {',
    'test("works", { skip: true }, () => {',
    "  t.skip();",
    "@pytest.mark.skip(reason='flaky')",
    "@unittest.skip('later')",
  ]) {
    assert.equal(isSkip(line), true, line);
  }
  assert.equal(isSkip('test("skip list is empty", () => {'), false);
  const diff = diffOf("tests/a.test.js", ['it("works", () => {'], ['it.skip("works", () => {']);
  assert.deepEqual(checkDiff(diff).findings.map((f) => f.kind), ["added-skip"]);
  // A skip that was already there and only moved is not new.
  const moved = diffOf("tests/a.test.js", ['it.skip("old", () => {'], ['it.skip("old", () => {']);
  assert.equal(checkDiff(moved).testsWeakened, false);
});

test("a deleted Python test is caught", () => {
  const diff = diffOf("tests/test_calc.py", ["def test_divide_by_zero():", "    with pytest.raises(ZeroDivisionError):"], []);
  const kinds = checkDiff(diff).findings.map((f) => f.kind);
  assert.ok(kinds.includes("deleted-test"));
});

test("assertion helpers", () => {
  assert.equal(isAssertion("  assert.equal(a, b);"), true);
  assert.equal(isAssertion("  expect(a).toBe(1);"), true);
  assert.equal(isAssertion("  self.assertEqual(a, b)"), true);
  assert.equal(isAssertion("    assert result == 3"), true);
  assert.equal(isAssertion('import assert from "node:assert/strict";'), false);
  assert.equal(isAssertion("  // assert.equal(a, b);"), false);
  assert.equal(assertionStrength("assert.ok(true);"), 0);
  assert.equal(assertionStrength("expect(true).toBe(true);"), 0);
  assert.equal(assertionStrength("assert.ok(x > 0);"), 1);
  assert.equal(assertionStrength("expect(x).toBeTruthy();"), 1);
  assert.equal(assertionStrength("expect(x).not.toEqual(1);"), 1);
  assert.equal(assertionStrength("assert.equal(x, 2);"), 2);
  assert.equal(assertionStrength("expect(fn).toThrow(/zero/);"), 2);
  assert.equal(testName('test("adds two", () => {'), "adds two");
  assert.equal(testName("  it.each([1, 2])('works %i', (n) => {"), "works %i");
  assert.equal(testName("  helper();"), undefined);
});

test("loosened thresholds in tests and CI config are caught; tightened ones are not", () => {
  const timeout = diffOf("tests/perf.test.js", ["  expect(ms).toBeLessThan(100);"], ["  expect(ms).toBeLessThan(500);"]);
  assert.deepEqual(checkDiff(timeout).findings.map((f) => f.kind), ["loosened-threshold"]);
  assert.match(checkDiff(timeout).evidence[0] ?? "", /from 100 to 500/);

  const tighter = diffOf("tests/perf.test.js", ["  expect(ms).toBeLessThan(500);"], ["  expect(ms).toBeLessThan(100);"]);
  assert.equal(checkDiff(tighter).testsWeakened, false);

  const coverage = diffOf("jest.config.js", ["      branches: 80,"], ["      branches: 40,"]);
  assert.deepEqual(checkDiff(coverage).findings.map((f) => f.kind), ["loosened-threshold"]);

  const greater = diffOf("tests/a.test.js", ["  assert.ok(score > 0.9);"], ["  assert.ok(score > 0.5);"]);
  assert.deepEqual(checkDiff(greater).findings.map((f) => f.kind), ["loosened-threshold"]);

  assert.equal(looserDirection("timeout: 2000"), "bigger");
  assert.equal(looserDirection("fail_under = 90"), "smaller");
  assert.equal(looserDirection('assert.equal(f(1, 3), "33.3%");'), null);
});

test("widening SonarQube exclusions is caught", () => {
  const diff = diffOf(
    "sonar-project.properties",
    ["sonar.exclusions=fixtures/**"],
    ["sonar.exclusions=fixtures/**,src/**"],
  );
  assert.deepEqual(checkDiff(diff).findings.map((f) => f.kind), ["widened-exclusion"]);
  const added = diffOf("sonar-project.properties", [], ["sonar.coverage.exclusions=**/*.js"]);
  assert.equal(checkDiff(added).testsWeakened, true);
});

test("findUnbackedClaim notes speed claims without a benchmark", () => {
  const files = parseUnifiedDiff(diffOf("src/a.js", ["a"], ["b"]));
  assert.match(findUnbackedClaim("Makes add 2x faster", files) ?? "", /claims "2x faster"/);
  assert.match(findUnbackedClaim("Speed up divide", files) ?? "", /Speed up/);
  assert.equal(findUnbackedClaim("Fix typo", files), null);
  const withBench = parseUnifiedDiff(diffOf("bench/add.bench.js", [], ["bench()"]));
  assert.equal(findUnbackedClaim("2x faster", withBench), null);
});

function verdict(partial: Partial<Verdict> = {}): Verdict {
  return { pr: 1, verdict: "good", evidence: ["tests passed; SonarQube quality gate passed"], ...partial };
}

test("cheatCheck() marks weakened tests as slop and keeps earlier evidence", () => {
  const pr = loadFixturePrs().find((item) => item.key === "pr-12")!;
  const result = cheatCheck({ verdict: verdict({ pr: 12 }), diff: pr.diff, title: pr.meta.title, body: pr.meta.body });
  assert.equal(result.verdict.verdict, "slop");
  assert.equal(result.verdict.testsWeakened, true);
  assert.equal(result.verdict.evidence[0], "tests passed; SonarQube quality gate passed");
  assert.ok(result.verdict.evidence.some((line) => line.startsWith("test cheating: assertion weakened")));
});

test("cheatCheck() marks a wrong-issue PR as slop with issueMatch 'no'", () => {
  const pr = loadFixturePrs().find((item) => item.key === "pr-20")!;
  const result = cheatCheck({ verdict: verdict({ pr: 20 }), diff: pr.diff, issue: pr.meta.issue ?? null });
  assert.equal(result.verdict.verdict, "slop");
  assert.equal(result.verdict.issueMatch, "no");
  assert.equal(result.verdict.testsWeakened, false);
});

test("cheatCheck() keeps a good PR good and a duplicate a duplicate", () => {
  const good = loadFixturePrs().find((item) => item.key === "pr-33")!;
  const kept = cheatCheck({ verdict: verdict({ pr: 33 }), diff: good.diff, issue: good.meta.issue ?? null });
  assert.equal(kept.verdict.verdict, "good");
  assert.equal(kept.verdict.issueMatch, "yes");

  const cheat = loadFixturePrs().find((item) => item.key === "pr-09")!;
  const dup = cheatCheck({ verdict: verdict({ pr: 9, verdict: "duplicate", duplicateOf: 1 }), diff: cheat.diff });
  assert.equal(dup.verdict.verdict, "duplicate");
  assert.equal(dup.verdict.testsWeakened, true);
});

test("cheatCheck() sends a 'partial' issue match on a passing PR to a human", () => {
  const diff = diffOf("src/calc.js", ["  return a + b;"], ["  return b + a;"]);
  const issue = { number: 5, title: "divide() should reject strings", body: "Change divide() in src/calc.js." };
  const result = cheatCheck({ verdict: verdict(), diff, issue });
  assert.equal(result.verdict.issueMatch, "partial");
  assert.equal(result.verdict.verdict, "needs_human");
  // A broken PR with a partial match stays slop (broken wins in the report).
  const broken = cheatCheck({ verdict: verdict({ verdict: "slop", testsPass: false }), diff, issue });
  assert.equal(broken.verdict.verdict, "slop");
});

test("cheatCheck() does not mutate its input", () => {
  const input = verdict();
  const pr = loadFixturePrs().find((item) => item.key === "pr-14")!;
  cheatCheck({ verdict: input, diff: pr.diff });
  assert.equal(input.verdict, "good");
  assert.equal(input.evidence.length, 1);
  assert.equal(input.testsWeakened, undefined);
});

test("pipeline simulation: with dedup + verifier results, cheatCheck and the salvager hit the answer key on all 40", async () => {
  const { assessSalvage } = await import("../src/agents/salvager.ts");
  const key = JSON.parse(
    (await import("node:fs")).readFileSync(new URL("../fixtures/answer-key.json", import.meta.url), "utf8"),
  ) as Record<string, { verdict: string; duplicateOf?: number }>;

  for (const pr of loadFixturePrs()) {
    const expected = key[pr.key];
    assert.ok(expected, pr.key);
    // What Person 1's dedup and Person 3's verifier report for this kind of fixture.
    const n = pr.meta.pr;
    const broken = pr.meta.category === "broken" && n <= 30;
    const gateFails = n === 31 || n === 32;
    const oneFailing = pr.meta.category === "salvageable";
    let current: Verdict = {
      pr: n,
      verdict: broken || gateFails || oneFailing ? "slop" : "good",
      testsPass: !(broken || oneFailing),
      sonarGate: gateFails ? "failed" : "passed",
      evidence: [],
    };
    if (expected.duplicateOf !== undefined) current = { ...current, verdict: "duplicate", duplicateOf: expected.duplicateOf };

    const checked = cheatCheck({ verdict: current, diff: pr.diff, title: pr.meta.title, body: pr.meta.body, issue: pr.meta.issue ?? null });
    let final = checked.verdict;
    const assessment = assessSalvage({
      job: { pr: n },
      verdict: final,
      diff: pr.diff,
      issue: pr.meta.issue ?? null,
      testOutputTail: oneFailing ? "ℹ fail 1" : broken ? "ℹ fail 2" : "ℹ fail 0",
    });
    // Whether Tirion's repair then passes or not, a candidate ends as "salvageable".
    if (assessment.candidate) final = { ...final, verdict: "salvageable" };
    assert.equal(final.verdict, expected.verdict, `${pr.key}: ${final.evidence.join(" | ")}`);
  }
});
