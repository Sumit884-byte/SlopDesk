import test from "node:test";
import assert from "node:assert/strict";
import { extractTargets, linkedIssueNumbers, matchIssue } from "../src/tools/issueMatch.ts";
import { loadFixturePrs } from "./helpers/fixtureDiffs.ts";

test("linkedIssueNumbers reads Fixes / Closes / Resolves", () => {
  assert.deepEqual(linkedIssueNumbers("Fixes #12.\n\ncloses #7, resolves: #3. Also see #99. fixed #12"), [12, 7, 3]);
  assert.deepEqual(linkedIssueNumbers("Related to #4"), []);
});

test("extractTargets finds files and function names, not builtins or prose", () => {
  const targets = extractTargets({
    title: "average() should round the result",
    body: "average([1, 2, 2]) returns 1.67 with Math.round(x). Return (part / whole) in src/calc.js. Throw a TypeError(). See `formatPercent`.",
  });
  assert.deepEqual(targets.files, ["src/calc.js"]);
  assert.deepEqual(targets.symbols.sort(), ["average", "formatPercent"]);
});

test("issueMatch on the fixtures: wrong-issue PRs are 'no', real fixes are 'yes'", () => {
  const prs = loadFixturePrs().filter((pr) => pr.meta.issue !== undefined);
  assert.equal(prs.length, 16);
  for (const pr of prs) {
    const result = matchIssue(pr.meta.issue!, pr.diff);
    const expected = pr.meta.category === "wrong-issue" ? "no" : "yes";
    assert.equal(result.match, expected, `${pr.key}: ${result.evidence}`);
    assert.match(result.evidence, new RegExp(`#${pr.meta.issue!.number}`));
  }
});

const ISSUE = { number: 5, title: "divide() should reject strings", body: "Change divide() in src/calc.js." };

test("issueMatch is 'partial' when the right file changes but not the named function", () => {
  const diff = `diff --git a/src/calc.js b/src/calc.js
--- a/src/calc.js
+++ b/src/calc.js
@@ -1,3 +1,3 @@
 export function add(a, b) {
-  return a + b;
+  return b + a;
 }
`;
  const result = matchIssue(ISSUE, diff);
  assert.equal(result.match, "partial");
  assert.match(result.evidence, /touches src\/calc\.js but not divide\(\)/);
});

test("issueMatch is 'partial' when only tests mention the named function", () => {
  const diff = `diff --git a/tests/calc.test.js b/tests/calc.test.js
--- a/tests/calc.test.js
+++ b/tests/calc.test.js
@@ -1,1 +1,4 @@
 import test from "node:test";
+test("divide rejects strings", () => {
+  assert.throws(() => divide("1", 2), TypeError);
+});
`;
  const result = matchIssue({ number: 5, title: "divide() should reject strings", body: "" }, diff);
  assert.equal(result.match, "partial");
  assert.match(result.evidence, /only changes tests/);
});

test("issueMatch counts a call-site change in source as touching the function", () => {
  const diff = `diff --git a/src/app.js b/src/app.js
--- a/src/app.js
+++ b/src/app.js
@@ -10,3 +10,3 @@
   const x = 1;
-  run(x);
+  run(divide(x, 2));
   const y = 2;
`;
  assert.equal(matchIssue(ISSUE, diff).match, "yes");
});

test("issueMatch with only a file name in the issue", () => {
  const issue = { number: 9, title: "Typo in src/format.js", body: "There is a typo." };
  const diff = "diff --git a/src/format.js b/src/format.js\n--- a/src/format.js\n+++ b/src/format.js\n@@ -1 +1 @@\n-// tpyo\n+// typo\n";
  assert.equal(matchIssue(issue, diff).match, "yes");
});

test("issueMatch cannot tell when the issue names no code", () => {
  const issue = { number: 3, title: "It is slow", body: "Please make it faster." };
  const result = matchIssue(issue, "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-a\n+b\n");
  assert.equal(result.match, undefined);
  assert.match(result.evidence, /names no function or file/);
});
