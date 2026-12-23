import { test } from "node:test";
import assert from "node:assert/strict";
import { compareFingerprints, dedup, findDuplicate, fingerprint, jaccard, type DedupFingerprint } from "../src/agents/dedup.ts";
import { loadFixturePrs } from "./helpers/fixtureDiffs.ts";

const diffA = `diff --git a/src/calc.js b/src/calc.js
--- a/src/calc.js
+++ b/src/calc.js
@@ -1,3 +1,7 @@
 export function add(a, b) {
   return a + b;
 }
+
+export function clamp(value, min, max) {
+  return Math.min(Math.max(value, min), max);
+}
`;

// Same change, reflowed and with different spacing.
const diffACopy = `diff --git a/src/calc.js b/src/calc.js
--- a/src/calc.js
+++ b/src/calc.js
@@ -1,3 +1,7 @@
 export function add(a, b) {
   return a + b;
 }
+
+export function clamp(value, min, max) {
+    return Math.min(Math.max(value,min),max);
+}
`;

const diffOther = `diff --git a/src/calc.js b/src/calc.js
--- a/src/calc.js
+++ b/src/calc.js
@@ -1,3 +1,3 @@
 export function add(a, b) {
-  return a + b;
+  return Number(a) + Number(b);
 }
`;

test("jaccard", () => {
  assert.equal(jaccard(["a", "b"], ["b", "c"]), 1 / 3);
  assert.equal(jaccard([], []), 0);
  assert.equal(jaccard(["a"], ["a"]), 1);
});

test("fingerprint keeps files and shingles; whitespace does not matter", () => {
  const a = fingerprint(1, diffA);
  const b = fingerprint(2, diffACopy);
  assert.deepEqual(a.files, ["src/calc.js"]);
  assert.ok(a.shingles.length > 5);
  assert.deepEqual(a.shingles, b.shingles);
});

test("fingerprint of a tiny change and of a deleted file", () => {
  const tiny = fingerprint(1, "diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-a\n+b\n");
  assert.equal(tiny.shingles.length, 1);
  const deleted = fingerprint(2, "diff --git a/t.test.js b/t.test.js\ndeleted file mode 100644\n--- a/t.test.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n");
  assert.ok(deleted.shingles.includes("t.test.js|<deleted>"));
});

test("findDuplicate: same change is a duplicate, a different change to the same file is not", () => {
  const a = fingerprint(1, diffA);
  assert.equal(findDuplicate(fingerprint(2, diffACopy), [a])?.pr, 1);
  assert.equal(findDuplicate(fingerprint(3, diffOther), [a]), null);
});

test("findDuplicate only looks at earlier PRs and skips empty fingerprints", () => {
  const later = fingerprint(5, diffA);
  assert.equal(findDuplicate(fingerprint(2, diffACopy), [later]), null);
  const empty: DedupFingerprint = { pr: 1, files: ["src/calc.js"], shingles: [] };
  assert.equal(findDuplicate(fingerprint(2, diffACopy), [empty]), null);
});

test("findDuplicate picks the best match, then the lowest PR", () => {
  const a1 = fingerprint(1, diffA);
  const a3 = fingerprint(3, diffA);
  assert.equal(findDuplicate(fingerprint(4, diffACopy), [a3, a1])?.pr, 1);
  const partial: DedupFingerprint = { ...a1, pr: 2, shingles: a1.shingles.slice(0, -2) };
  const match = findDuplicate(fingerprint(5, diffA), [partial, a3]);
  assert.equal(match?.pr, 3);
  assert.equal(compareFingerprints(a1, a3).changeSimilarity, 1);
});

test("dedup step marks the duplicate and points a copy of a copy at the original", () => {
  const original = fingerprint(1, diffA);
  const copy = fingerprint(2, diffA);
  const result = dedup({
    verdict: { pr: 3, verdict: "good", evidence: ["earlier"] },
    diff: diffACopy,
    earlier: [copy],
    duplicateOf: (pr) => (pr === 2 ? 1 : undefined),
  });
  assert.equal(result.verdict.verdict, "duplicate");
  assert.equal(result.verdict.duplicateOf, 1);
  assert.match(result.verdict.evidence[1] ?? "", /duplicate of #1: 100% same files, 100% same changes \(via #2\)/);
  assert.equal(result.verdict.evidence[0], "earlier");
  assert.equal(result.fingerprint.pr, 3);
  void original;
});

test("dedup step leaves a unique PR alone and does not mutate the input", () => {
  const input = { pr: 2, verdict: "good" as const, evidence: [] as string[] };
  const result = dedup({ verdict: input, diff: diffOther, earlier: [fingerprint(1, diffA)] });
  assert.equal(result.verdict.verdict, "good");
  assert.equal(result.match, null);
  assert.deepEqual(input.evidence, []);
});

test("fixtures: exactly the four planted duplicates are found, each pointing at its original", () => {
  const prs = loadFixturePrs();
  const seen: DedupFingerprint[] = [];
  const found = new Map<number, number>();
  for (const item of prs) {
    const result = dedup({ verdict: { pr: item.meta.pr, verdict: "good", evidence: [] }, diff: item.diff, earlier: seen });
    if (result.verdict.verdict === "duplicate") found.set(item.meta.pr, result.verdict.duplicateOf ?? -1);
    seen.push(result.fingerprint);
  }
  assert.deepEqual([...found.entries()], [
    [2, 1],
    [4, 3],
    [6, 5],
    [8, 7],
  ]);
});
