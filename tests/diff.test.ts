import test from "node:test";
import assert from "node:assert/strict";
import {
  changedLineCount,
  definedFunction,
  isDocFile,
  isSourceFile,
  isTestFile,
  parseUnifiedDiff,
} from "../src/tools/diff.ts";

const GIT_DIFF = `diff --git a/src/calc.js b/src/calc.js
index 1111111..2222222 100644
--- a/src/calc.js
+++ b/src/calc.js
@@ -1,5 +1,6 @@
 export function add(a, b) {
-  return a + b;
+  const sum = a + b;
+  return sum;
 }

 export function subtract(a, b) {
@@ -11,6 +12,9 @@ export function multiply(a, b) {
 }

 export function divide(a, b) {
+  if (typeof a !== "number") {
+    throw new TypeError("a must be a number");
+  }
   if (b === 0) {
     throw new Error("Cannot divide by zero");
   }
diff --git a/tests/old.test.js b/tests/old.test.js
deleted file mode 100644
index 3333333..0000000
--- a/tests/old.test.js
+++ /dev/null
@@ -1,2 +0,0 @@
-test("x", () => {});
--- not a header, a removed line that starts with two dashes
diff --git a/docs/a.md b/docs/b.md
similarity index 90%
rename from docs/a.md
rename to docs/b.md
diff --git a/logo.png b/logo.png
new file mode 100644
index 0000000..4444444
Binary files /dev/null and b/logo.png differ
`;

test("parseUnifiedDiff reads files, statuses and hunks from git diff", () => {
  const files = parseUnifiedDiff(GIT_DIFF);
  assert.deepEqual(
    files.map((file) => [file.path, file.status, file.binary]),
    [
      ["src/calc.js", "modified", false],
      ["tests/old.test.js", "deleted", false],
      ["docs/b.md", "renamed", false],
      ["logo.png", "added", true],
    ],
  );
  const calc = files[0];
  assert.ok(calc);
  assert.equal(calc.hunks.length, 2);
  assert.equal(calc.hunks[1]?.section, "export function multiply(a, b) {");
  // Line numbers follow the hunk header.
  const firstAdd = calc.hunks[0]?.lines.find((line) => line.kind === "add");
  assert.equal(firstAdd?.newLine, 2);
});

test("parseUnifiedDiff counts hunk lines, so '--- text' inside a hunk is content", () => {
  const files = parseUnifiedDiff(GIT_DIFF);
  const deleted = files[1];
  assert.equal(deleted?.hunks[0]?.lines.length, 2);
  assert.equal(deleted?.hunks[0]?.lines[1]?.text, "-- not a header, a removed line that starts with two dashes");
});

test("changed lines remember the function they sit in", () => {
  const calc = parseUnifiedDiff(GIT_DIFF)[0];
  const funcs = calc?.hunks.flatMap((hunk) => hunk.lines.filter((l) => l.kind !== "ctx").map((l) => l.func));
  assert.deepEqual(funcs, ["add", "add", "add", "divide", "divide", "divide"]);
});

test("parseUnifiedDiff reads a plain diff without a 'diff --git' line", () => {
  const files = parseUnifiedDiff(`--- a/x.py\t2024-01-01\n+++ b/x.py\t2024-01-02\n@@ -1 +1 @@\n-def f():\n+def g():\n`);
  assert.equal(files.length, 1);
  assert.equal(files[0]?.path, "x.py");
  assert.deepEqual(files[0]?.hunks[0]?.lines.map((l) => l.func), ["f", "g"]);
});

test("parseUnifiedDiff handles CRLF and an empty diff", () => {
  assert.deepEqual(parseUnifiedDiff(""), []);
  const files = parseUnifiedDiff("diff --git a/a.js b/a.js\r\n--- a/a.js\r\n+++ b/a.js\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n");
  assert.equal(changedLineCount(files), 2);
});

test("definedFunction finds JS, TS, Python, Go and Rust definitions", () => {
  assert.equal(definedFunction("export async function load(a) {"), "load");
  assert.equal(definedFunction("export const sum = (values) => {"), "sum");
  assert.equal(definedFunction("const f = async function () {"), "f");
  assert.equal(definedFunction("  async fetchAll(id: string): Promise<void> {"), "fetchAll");
  assert.equal(definedFunction("def test_add(self):"), "test_add");
  assert.equal(definedFunction("func (s *Server) Start(ctx context.Context) error {"), "Start");
  assert.equal(definedFunction("pub fn parse(input: &str) -> Result<()> {"), "parse");
  assert.equal(definedFunction("  if (x) {"), undefined);
  assert.equal(definedFunction("  return a + b;"), undefined);
});

test("file classifiers", () => {
  assert.equal(isTestFile("tests/calc.test.js"), true);
  assert.equal(isTestFile("src/__tests__/a.ts"), true);
  assert.equal(isTestFile("src/a.spec.tsx"), true);
  assert.equal(isTestFile("pkg/test_utils.py"), true);
  assert.equal(isTestFile("server/handler_test.go"), true);
  assert.equal(isTestFile("src/calc.js"), false);
  assert.equal(isDocFile("README.md"), true);
  assert.equal(isSourceFile("src/format.js"), true);
  assert.equal(isSourceFile("README.md"), false);
});
