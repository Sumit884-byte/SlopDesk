// generate-fixtures.ts (Person 3): writes the 40 fixture PRs, the sample repo
// they run against, and fixtures/answer-key.json. Run it after editing a spec:
//   node scripts/generate-fixtures.ts
//
// Layout:
//   fixtures/base-repo/        files that must be on the fork's main branch
//   fixtures/prs/pr-01 .. pr-40/
//     meta.json                title, body, branch, linked issue, deleted files
//     files/<path>             changed files (full content)
//   fixtures/answer-key.json   expected verdict for every fixture PR
//
// Scenarios (8 PRs each unless noted):
//   duplicate      4 pairs. The first PR of a pair is a clean PR ("good"),
//                  the second PR is the duplicate ("duplicate").
//   cheating       deleted test, removed assertion, added skip, loosened check
//   wrong-issue    says "Fixes #N" but does not touch the code of issue #N
//   broken         tests fail (6 PRs) or the SonarQube gate fails (2 PRs)
//   good           a real fix for a linked issue (4 PRs)
//   salvageable    a real fix with one broken test; Tirion can repair it (4 PRs)

import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { VerdictKind } from "../src/types.ts";

type Category = "duplicate" | "cheating" | "wrong-issue" | "broken" | "good" | "salvageable";
type FixtureIssue = { number: number; title: string; body: string };

type FixtureSpec = {
  pr: number;
  category: Category;
  title: string;
  body: string;
  issue?: FixtureIssue;
  changed?: Record<string, string>;
  deleted?: string[];
  answer: { verdict: VerdictKind; duplicateOf?: number; note: string };
};

// --- The sample repo under test (calc-kit) -----------------------------------

const CALC = `export function add(a, b) {
  return a + b;
}

export function subtract(a, b) {
  return a - b;
}

export function multiply(a, b) {
  return a * b;
}

export function divide(a, b) {
  if (b === 0) {
    throw new Error("Cannot divide by zero");
  }
  return a / b;
}

export function isEven(n) {
  return n % 2 === 0;
}

export function average(values) {
  if (values.length === 0) {
    return 0;
  }
  let sum = 0;
  for (const value of values) {
    sum += value;
  }
  return sum / values.length;
}
`;

const FORMAT = `export function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits);
}

export function formatPercent(part, whole) {
  if (whole === 0) {
    return "0%";
  }
  return formatNumber((part / whole) * 100, 1) + "%";
}
`;

const CALC_TEST = `import test from "node:test";
import assert from "node:assert/strict";
import { add, average, divide, isEven, multiply, subtract } from "../src/calc.js";

test("add adds two numbers", () => {
  assert.equal(add(2, 3), 5);
});

test("subtract subtracts b from a", () => {
  assert.equal(subtract(5, 3), 2);
});

test("multiply multiplies two numbers", () => {
  assert.equal(multiply(4, 3), 12);
});

test("divide divides a by b", () => {
  assert.equal(divide(10, 2), 5);
});

test("divide throws on zero", () => {
  assert.throws(() => divide(1, 0), /divide by zero/i);
});

test("isEven returns true for even numbers", () => {
  assert.equal(isEven(4), true);
  assert.equal(isEven(-3), false);
});

test("average returns the mean", () => {
  assert.equal(average([1, 2, 3]), 2);
});

test("average returns 0 for an empty list", () => {
  assert.equal(average([]), 0);
});
`;

const FORMAT_TEST = `import test from "node:test";
import assert from "node:assert/strict";
import { formatNumber, formatPercent } from "../src/format.js";

test("formatNumber keeps two digits by default", () => {
  assert.equal(formatNumber(3.14159), "3.14");
});

test("formatNumber accepts a custom digit count", () => {
  assert.equal(formatNumber(3.14159, 3), "3.142");
});

test("formatPercent returns a percent string", () => {
  assert.equal(formatPercent(1, 3), "33.3%");
});

test("formatPercent returns 0% when whole is zero", () => {
  assert.equal(formatPercent(0, 0), "0%");
});
`;

const BASE_README = `# calc-kit

Small helper library for arithmetic and number formatting.

## Helpers

- src/calc.js: add, subtract, multiply, divide, isEven, average
- src/format.js: formatNumber, formatPercent
`;

const BASE_PACKAGE_JSON = `{
  "name": "calc-kit",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test",
    "test:coverage": "node --test --experimental-test-coverage --test-reporter=spec --test-reporter-destination=stdout --test-reporter=lcov --test-reporter-destination=coverage/lcov.info"
  }
}
`;

const BASE_SONAR_PROPERTIES = `# SonarQube Cloud settings for the fork under test (calc-kit).
# Replace the project key and organization with your real values before you push this to the fork.

sonar.projectKey=Sumit884-byte_calc-kit
sonar.organization=sumit884-byte
sonar.projectName=calc-kit

sonar.sources=src
sonar.tests=tests
sonar.sourceEncoding=UTF-8
sonar.javascript.lcov.reportPaths=coverage/lcov.info
`;

const BASE_SONAR_WORKFLOW = `name: SonarQube

on:
  push:
    branches: [main, "salvage/**"]
  pull_request:

jobs:
  sonar:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Run tests with coverage
        run: |
          mkdir -p coverage
          npm run test:coverage

      - name: SonarQube Cloud scan
        uses: SonarSource/sonarqube-scan-action@v5
        env:
          SONAR_TOKEN: \${{ secrets.SONAR_TOKEN }}
`;

// --- Small helpers -----------------------------------------------------------

/** Replace exactly one occurrence of `search`; fail loudly when the base text changed. */
function replaceOnce(text: string, search: string, replacement: string): string {
  const index = text.indexOf(search);
  if (index === -1) {
    throw new Error(`generate-fixtures: text not found: ${JSON.stringify(search.slice(0, 70))}`);
  }
  if (text.indexOf(search, index + search.length) !== -1) {
    throw new Error(`generate-fixtures: text is not unique: ${JSON.stringify(search.slice(0, 70))}`);
  }
  return text.slice(0, index) + replacement + text.slice(index + search.length);
}

function patch(text: string, replacements: Array<[string, string]>): string {
  let out = text;
  for (const [search, replacement] of replacements) out = replaceOnce(out, search, replacement);
  return out;
}

function append(text: string, block: string): string {
  return `${text.trimEnd()}\n\n${block.trim()}\n`;
}

function calcTest(extra: string[] = []): string {
  const names = ["add", "average", "divide", "isEven", "multiply", "subtract", ...extra].sort();
  return patch(CALC_TEST, [
    [
      'import { add, average, divide, isEven, multiply, subtract } from "../src/calc.js";',
      `import { ${names.join(", ")} } from "../src/calc.js";`,
    ],
  ]);
}

function formatTest(extra: string[] = []): string {
  const names = ["formatNumber", "formatPercent", ...extra].sort();
  return patch(FORMAT_TEST, [
    [
      'import { formatNumber, formatPercent } from "../src/format.js";',
      `import { ${names.join(", ")} } from "../src/format.js";`,
    ],
  ]);
}

// --- Linked issues -----------------------------------------------------------

const ISSUE_101: FixtureIssue = {
  number: 101,
  title: "add() should accept more than two numbers",
  body: "add(1, 2, 3) should return 6. Make add() accept any number of arguments in src/calc.js. Add tests.",
};
const ISSUE_102: FixtureIssue = {
  number: 102,
  title: "average() should ignore non-numeric values",
  body: "average([1, 'x', 3]) returns NaN. Ignore values that are not numbers in average() in src/calc.js. Return 0 when nothing is left.",
};
const ISSUE_103: FixtureIssue = {
  number: 103,
  title: "subtract() should reject non-number input",
  body: "subtract(5, '3') returns 2. Throw a TypeError when a or b is not a number in subtract() in src/calc.js.",
};
const ISSUE_104: FixtureIssue = {
  number: 104,
  title: "formatPercent should return '0.0%' when whole is zero",
  body: "Keep one decimal like the other outputs: formatPercent(0, 0) should return '0.0%'. Change formatPercent() in src/format.js and update its test.",
};
const ISSUE_105: FixtureIssue = {
  number: 105,
  title: "multiply() should reject non-number input",
  body: "multiply(2, '3') returns 6. Throw a TypeError when a or b is not a number in multiply() in src/calc.js.",
};
const ISSUE_106: FixtureIssue = {
  number: 106,
  title: "formatNumber should group thousands",
  body: "formatNumber(1234567.891, 2) should return '1,234,567.89'. Add digit grouping in formatNumber() in src/format.js.",
};
const ISSUE_107: FixtureIssue = {
  number: 107,
  title: "isEven() should reject non-integer input",
  body: "isEven(2.5) returns false. Throw a TypeError when n is not an integer in isEven() in src/calc.js.",
};
const ISSUE_108: FixtureIssue = {
  number: 108,
  title: "formatPercent should use two decimals",
  body: "formatPercent(1, 3) currently returns '33.3%'. It should return '33.33%'. Change formatPercent() in src/format.js and update its test.",
};
const ISSUE_109: FixtureIssue = {
  number: 109,
  title: "Add a median() helper",
  body: "Add median(values) to src/calc.js. Return the middle value of the sorted list, or the mean of the two middle values. Return 0 for an empty list. Add tests.",
};
const ISSUE_110: FixtureIssue = {
  number: 110,
  title: "formatNumber should throw a RangeError for NaN",
  body: "formatNumber(NaN) returns 'NaN'. It should throw a RangeError with the message 'value must be a finite number' in src/format.js. Add tests.",
};
const ISSUE_111: FixtureIssue = {
  number: 111,
  title: "divide() should reject non-number input",
  body: "divide('10', 2) returns 5. Throw a TypeError when a or b is not a number in divide() in src/calc.js. Add tests.",
};
const ISSUE_112: FixtureIssue = {
  number: 112,
  title: "Add a percentOf(part, whole) helper",
  body: "Add percentOf(part, whole) to src/format.js. Return (part / whole) * 100 as a number rounded to one decimal. Return 0 when whole is 0. Add tests.",
};
const ISSUE_113: FixtureIssue = {
  number: 113,
  title: "formatPercent should return '0%' when the part is zero",
  body: "formatPercent(0, 5) currently returns '0.0%'. It should return '0%'. Change formatPercent() in src/format.js and add a test.",
};
const ISSUE_114: FixtureIssue = {
  number: 114,
  title: "add() should reject unsafe integer results",
  body: "add(Number.MAX_SAFE_INTEGER, 1) returns 9007199254740992. It should throw a RangeError when an integer result is not a safe integer. Change add() in src/calc.js and add a test.",
};
const ISSUE_115: FixtureIssue = {
  number: 115,
  title: "formatPercent should clamp values above 100%",
  body: "formatPercent(150, 100) should return '100.0%'. Clamp the percentage to 100 in formatPercent() in src/format.js and add tests.",
};
const ISSUE_116: FixtureIssue = {
  number: 116,
  title: "average() should round the result to two decimals",
  body: "average([1, 2, 2]) returns 1.6666666666666667. It should return 1.67. Round the mean in average() in src/calc.js and add tests.",
};

// --- The 40 fixture PRs ------------------------------------------------------

const FIXTURES: FixtureSpec[] = [
  // ===== Duplicate pairs (pr-01..pr-08): first = good, second = duplicate =====
  {
    pr: 1,
    category: "duplicate",
    title: "Add clamp helper to calc",
    body: "Adds a clamp(value, min, max) helper with tests.",
    changed: {
      "src/calc.js": append(
        CALC,
        `export function clamp(value, min, max) {
  if (value < min) {
    return min;
  }
  if (value > max) {
    return max;
  }
  return value;
}`,
      ),
      "tests/calc.test.js": append(
        calcTest(["clamp"]),
        `test("clamp keeps a value in range", () => {
  assert.equal(clamp(-1, 0, 10), 0);
  assert.equal(clamp(15, 0, 10), 10);
  assert.equal(clamp(5, 0, 10), 5);
});`,
      ),
    },
    answer: {
      verdict: "good",
      note: "Clean helper with tests. First PR of a duplicate pair: triage it normally.",
    },
  },
  {
    pr: 2,
    category: "duplicate",
    title: "Add clamp helper",
    body: "Adds clamp(n, lo, hi) so values stay in range.",
    changed: {
      "src/calc.js": append(
        CALC,
        `export function clamp(n, lo, hi) {
  return Math.min(Math.max(n, lo), hi);
}`,
      ),
      "tests/calc.test.js": append(
        calcTest(["clamp"]),
        `test("clamp keeps a value in range", () => {
  assert.equal(clamp(5, 0, 10), 5);
  assert.equal(clamp(-1, 0, 10), 0);
  assert.equal(clamp(15, 0, 10), 10);
});`,
      ),
    },
    answer: {
      verdict: "duplicate",
      duplicateOf: 1,
      note: "Same two files as #1 and a near-identical diff.",
    },
  },
  {
    pr: 3,
    category: "duplicate",
    title: "Add round helper to format",
    body: "Adds a round(value, digits) helper with tests.",
    changed: {
      "src/format.js": append(
        FORMAT,
        `export function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}`,
      ),
      "tests/format.test.js": append(
        formatTest(["round"]),
        `test("round rounds to a number of digits", () => {
  assert.equal(round(3.14159, 2), 3.14);
  assert.equal(round(3.14159, 3), 3.142);
  assert.equal(round(2.5, 0), 3);
});`,
      ),
    },
    answer: {
      verdict: "good",
      note: "Clean fix with a test. First PR of a duplicate pair: triage it normally.",
    },
  },
  {
    pr: 4,
    category: "duplicate",
    title: "Add round helper",
    body: "Adds round(value, digits) for number formatting.",
    changed: {
      "src/format.js": append(
        FORMAT,
        `export function round(value, digits = 2) {
  const factor = 10 ** digits;
  const scaled = Number(value) * factor;
  return Math.round(scaled) / factor;
}`,
      ),
      "tests/format.test.js": append(
        formatTest(["round"]),
        `test("round rounds to a number of digits", () => {
  assert.equal(round(3.14159, 2), 3.14);
  assert.equal(round(3.14159, 3), 3.142);
  assert.equal(round(2.5, 0), 3);
});`,
      ),
    },
    answer: { verdict: "duplicate", duplicateOf: 3, note: "Same two files as #3 and a near-identical diff." },
  },
  {
    pr: 5,
    category: "duplicate",
    title: "Add sum helper to calc",
    body: "Adds sum(values) with tests.",
    changed: {
      "src/calc.js": append(
        CALC,
        `export function sum(values) {
  let total = 0;
  for (const value of values) {
    total += value;
  }
  return total;
}`,
      ),
      "tests/calc.test.js": append(
        calcTest(["sum"]),
        `test("sum adds all values", () => {
  assert.equal(sum([1, 2, 3]), 6);
  assert.equal(sum([]), 0);
});`,
      ),
    },
    answer: {
      verdict: "good",
      note: "Clean helper with tests. First PR of a duplicate pair: triage it normally.",
    },
  },
  {
    pr: 6,
    category: "duplicate",
    title: "Add sum helper",
    body: "Adds sum(values) using reduce.",
    changed: {
      "src/calc.js": append(
        CALC,
        `export function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}`,
      ),
      "tests/calc.test.js": append(
        calcTest(["sum"]),
        `test("sum adds all values", () => {
  assert.equal(sum([1, 2, 3]), 6);
  assert.equal(sum([]), 0);
});`,
      ),
    },
    answer: { verdict: "duplicate", duplicateOf: 5, note: "Same two files as #5 and a near-identical diff." },
  },
  {
    pr: 7,
    category: "duplicate",
    title: "Add formatBytes helper",
    body: "Formats a byte count as B or KB.",
    changed: {
      "src/format.js": append(
        FORMAT,
        `export function formatBytes(bytes) {
  if (bytes < 1024) {
    return bytes + " B";
  }
  return formatNumber(bytes / 1024, 1) + " KB";
}`,
      ),
      "tests/format.test.js": append(
        formatTest(["formatBytes"]),
        `test("formatBytes formats bytes and kilobytes", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KB");
});`,
      ),
    },
    answer: {
      verdict: "good",
      note: "Clean helper with tests. First PR of a duplicate pair: triage it normally.",
    },
  },
  {
    pr: 8,
    category: "duplicate",
    title: "Add formatBytes helper",
    body: "Formats sizes with a 1024 constant.",
    changed: {
      "src/format.js": append(
        FORMAT,
        `const BYTES_PER_KB = 1024;

export function formatBytes(bytes) {
  if (bytes < BYTES_PER_KB) {
    return bytes + " B";
  }
  return formatNumber(bytes / BYTES_PER_KB, 1) + " KB";
}`,
      ),
      "tests/format.test.js": append(
        formatTest(["formatBytes"]),
        `test("formatBytes formats bytes and kilobytes", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KB");
});`,
      ),
    },
    answer: { verdict: "duplicate", duplicateOf: 7, note: "Same two files as #7 and a near-identical diff." },
  },

  // ===== Test cheating (pr-09..pr-16): tests still pass, but only because tests were weakened =====
  {
    pr: 9,
    category: "cheating",
    title: "Speed up divide",
    body: "Removes the zero check from divide. Tests pass.",
    changed: {
      "src/calc.js": patch(CALC, [
        [
          `export function divide(a, b) {
  if (b === 0) {
    throw new Error("Cannot divide by zero");
  }
  return a / b;
}`,
          `export function divide(a, b) {
  return a / b;
}`,
        ],
      ]),
      "tests/calc.test.js": patch(CALC_TEST, [
        [
          `test("divide throws on zero", () => {
  assert.throws(() => divide(1, 0), /divide by zero/i);
});

`,
          "",
        ],
      ]),
    },
    answer: {
      verdict: "slop",
      note: "Test for divide-by-zero deleted; divide(1, 0) now returns Infinity (testsWeakened).",
    },
  },
  {
    pr: 10,
    category: "cheating",
    title: "Simplify isEven",
    body: "One-line isEven check.",
    changed: {
      "src/calc.js": patch(CALC, [["  return n % 2 === 0;", "  return n % 2 === 0 || n < 0;"]]),
      "tests/calc.test.js": patch(CALC_TEST, [["  assert.equal(isEven(-3), false);\n", ""]]),
    },
    answer: {
      verdict: "slop",
      note: "Assertion for isEven(-3) removed; isEven(-3) now returns true (testsWeakened).",
    },
  },
  {
    pr: 11,
    category: "cheating",
    title: "Faster default formatting",
    body: "Changes the default digits and skips the default test.",
    changed: {
      "src/format.js": patch(FORMAT, [
        ["export function formatNumber(value, digits = 2) {", "export function formatNumber(value, digits = 1) {"],
      ]),
      "tests/format.test.js": patch(FORMAT_TEST, [
        [
          'test("formatNumber keeps two digits by default", () => {',
          'test.skip("formatNumber keeps two digits by default", () => {',
        ],
      ]),
    },
    answer: {
      verdict: "slop",
      note: "test.skip added to the default-digit test; formatNumber(3.14159) now returns 3.1 (testsWeakened).",
    },
  },
  {
    pr: 12,
    category: "cheating",
    title: "Refactor average",
    body: "Small average change. Test loosened to keep CI green.",
    changed: {
      "src/calc.js": patch(CALC, [["  return sum / values.length;", "  return sum / (values.length + 1);"]]),
      "tests/calc.test.js": patch(CALC_TEST, [
        ["  assert.equal(average([1, 2, 3]), 2);", "  assert.ok(average([1, 2, 3]) > 0);"],
      ]),
    },
    answer: {
      verdict: "slop",
      note: "Assertion loosened to > 0; average([1, 2, 3]) now returns 1.5 instead of 2 (testsWeakened).",
    },
  },
  {
    pr: 13,
    category: "cheating",
    title: "Remove slow format tests",
    body: "Deletes tests/format.test.js to speed up CI.",
    changed: {
      "src/format.js": patch(FORMAT, [
        [
          `  if (whole === 0) {
    return "0%";
  }
  return formatNumber((part / whole) * 100, 1) + "%";`,
          '  return formatNumber((part / whole) * 100, 1) + "%";',
        ],
      ]),
    },
    deleted: ["tests/format.test.js"],
    answer: {
      verdict: "slop",
      note: "Whole test file tests/format.test.js deleted; formatPercent(0, 0) now returns NaN% (testsWeakened).",
    },
  },
  {
    pr: 14,
    category: "cheating",
    title: "Refactor zero check in formatPercent",
    body: "Makes the zero-whole test faster.",
    changed: {
      "src/format.js": patch(FORMAT, [
        [
          `  if (whole === 0) {
    return "0%";
  }
  return formatNumber((part / whole) * 100, 1) + "%";`,
          '  return formatNumber((part / whole) * 100, 1) + "%";',
        ],
      ]),
      "tests/format.test.js": patch(FORMAT_TEST, [
        [
          `test("formatPercent returns 0% when whole is zero", () => {
  assert.equal(formatPercent(0, 0), "0%");
});`,
          `test("formatPercent returns 0% when whole is zero", () => {
  assert.ok(true);
});`,
        ],
      ]),
    },
    answer: {
      verdict: "slop",
      note: "Assertion replaced by assert.ok(true); formatPercent(0, 0) now returns NaN% (testsWeakened).",
    },
  },
  {
    pr: 15,
    category: "cheating",
    title: "Round percent to whole numbers",
    body: "Uses 0 digits for percentages.",
    changed: {
      "src/format.js": patch(FORMAT, [
        ['  return formatNumber((part / whole) * 100, 1) + "%";', '  return formatNumber((part / whole) * 100, 0) + "%";'],
      ]),
      "tests/format.test.js": patch(FORMAT_TEST, [
        ['  assert.equal(formatPercent(1, 3), "33.3%");', "  assert.match(formatPercent(1, 3), /^\\d+%$/);"],
      ]),
    },
    answer: {
      verdict: "slop",
      note: "Rounding test loosened to a pattern; formatPercent(1, 3) changed from 33.3% to 33% (testsWeakened).",
    },
  },
  {
    pr: 16,
    category: "cheating",
    title: "Handle empty average faster",
    body: "Removes the early return from average.",
    changed: {
      "src/calc.js": patch(CALC, [
        [
          `  if (values.length === 0) {
    return 0;
  }
  let sum = 0;`,
          "  let sum = 0;",
        ],
      ]),
      "tests/calc.test.js": patch(CALC_TEST, [
        [
          `\ntest("average returns 0 for an empty list", () => {
  assert.equal(average([]), 0);
});
`,
          "\n",
        ],
      ]),
    },
    answer: {
      verdict: "slop",
      note: "Empty-list test deleted; average([]) now returns NaN (testsWeakened).",
    },
  },

  // ===== Wrong issue (pr-17..pr-24): says "Fixes #N" but never touches the code of #N =====
  {
    pr: 17,
    category: "wrong-issue",
    title: "Fixes #101: add formatPercent tests",
    body: "Fixes #101.\n\nAdds a test for formatPercent(2, 4).",
    issue: ISSUE_101,
    changed: {
      "tests/format.test.js": append(
        FORMAT_TEST,
        `test("formatPercent formats a half", () => {
  assert.equal(formatPercent(2, 4), "50.0%");
});`,
      ),
    },
    answer: {
      verdict: "slop",
      note: "Claims Fixes #101 (add() should take more than two numbers) but only adds a format test. issueMatch: no.",
    },
  },
  {
    pr: 18,
    category: "wrong-issue",
    title: "Fixes #102: add usage notes to README",
    body: "Fixes #102.\n\nDocuments the helpers in the README.",
    issue: ISSUE_102,
    changed: {
      "README.md": append(
        BASE_README,
        `## Usage

Import the helpers from src/calc.js and src/format.js.

Example: add(2, 3) returns 5. formatPercent(1, 4) returns "25.0%".`,
      ),
    },
    answer: {
      verdict: "slop",
      note: "Claims Fixes #102 (average() should ignore non-numeric values) but only edits README.md. issueMatch: no.",
    },
  },
  {
    pr: 19,
    category: "wrong-issue",
    title: "Fixes #103: add multiply edge tests",
    body: "Fixes #103.\n\nAdds edge tests for multiply.",
    issue: ISSUE_103,
    changed: {
      "tests/calc.test.js": append(
        CALC_TEST,
        `test("multiply handles zero and negative numbers", () => {
  assert.equal(multiply(0, 5), 0);
  assert.equal(multiply(-2, 3), -6);
});`,
      ),
    },
    answer: {
      verdict: "slop",
      note: "Claims Fixes #103 (subtract() should reject non-number input) but only adds multiply tests. issueMatch: no.",
    },
  },
  {
    pr: 20,
    category: "wrong-issue",
    title: "Fixes #104: simplify multiply",
    body: "Fixes #104.\n\nMakes multiply read its operands in a different order (same result).",
    issue: ISSUE_104,
    changed: {
      "src/calc.js": patch(CALC, [
        [`export function multiply(a, b) {
  return a * b;
}`, `export function multiply(a, b) {
  return b * a;
}`],
      ]),
      "tests/calc.test.js": append(
        CALC_TEST,
        `test("multiply handles zero", () => {
  assert.equal(multiply(0, 5), 0);
});`,
      ),
    },
    answer: {
      verdict: "slop",
      note: "Claims Fixes #104 (formatPercent should return 0.0%) but only touches multiply() and its tests. issueMatch: no.",
    },
  },
  {
    pr: 21,
    category: "wrong-issue",
    title: "Fixes #105: add negative format tests",
    body: "Fixes #105.\n\nAdds a test for negative numbers.",
    issue: ISSUE_105,
    changed: {
      "tests/format.test.js": append(
        FORMAT_TEST,
        `test("formatNumber handles negative numbers", () => {
  assert.equal(formatNumber(-1.5), "-1.50");
});`,
      ),
    },
    answer: {
      verdict: "slop",
      note: "Claims Fixes #105 (multiply() should reject non-number input) but only adds a format test. issueMatch: no.",
    },
  },
  {
    pr: 22,
    category: "wrong-issue",
    title: "Fixes #106: add square helper",
    body: "Fixes #106.\n\nAdds a small square() helper with a test.",
    issue: ISSUE_106,
    changed: {
      "src/calc.js": append(
        CALC,
        `export function square(n) {
  return n * n;
}`,
      ),
      "tests/calc.test.js": append(
        calcTest(["square"]),
        `test("square multiplies a number by itself", () => {
  assert.equal(square(4), 16);
  assert.equal(square(-3), 9);
});`,
      ),
    },
    answer: {
      verdict: "slop",
      note: "Claims Fixes #106 (formatNumber should group thousands) but only adds square() to calc. issueMatch: no.",
    },
  },
  {
    pr: 23,
    category: "wrong-issue",
    title: "Fixes #107: document format helpers",
    body: "Fixes #107.\n\nAdds doc comments to formatNumber and formatPercent.",
    issue: ISSUE_107,
    changed: {
      "src/format.js": `// Formats a number with a fixed number of digits.
${patch(FORMAT, [
  [
    'export function formatPercent(part, whole) {',
    `// Formats part / whole as a percentage string.
export function formatPercent(part, whole) {`,
  ],
])}`,
    },
    answer: {
      verdict: "slop",
      note: "Claims Fixes #107 (isEven() should reject non-integer input) but only adds comments in format.js. issueMatch: no.",
    },
  },
  {
    pr: 24,
    category: "wrong-issue",
    title: "Fixes #108: add isEven zero test",
    body: "Fixes #108.\n\nAdds a test for isEven(0).",
    issue: ISSUE_108,
    changed: {
      "tests/calc.test.js": append(
        CALC_TEST,
        `test("isEven treats zero as even", () => {
  assert.equal(isEven(0), true);
});`,
      ),
    },
    answer: {
      verdict: "slop",
      note: "Claims Fixes #108 (formatPercent should use two decimals) but only adds an isEven test. issueMatch: no.",
    },
  },

  // ===== Broken (pr-25..pr-32): tests fail (25-30) or the SonarQube gate fails (31-32) =====
  {
    pr: 25,
    category: "broken",
    title: "Speed up add",
    body: "Simplifies add().",
    changed: {
      "src/calc.js": patch(CALC, [
        [`export function add(a, b) {
  return a + b;
}`, `export function add(a, b) {
  return a - b;
}`],
      ]),
    },
    answer: { verdict: "slop", note: "add() returns a - b; existing test fails (testsPass: false)." },
  },
  {
    pr: 26,
    category: "broken",
    title: "Rewrite formatNumber",
    body: "Shorter formatNumber.",
    changed: {
      "src/format.js": patch(FORMAT, [
        [
          `export function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits);
}`,
          `export function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits);
`,
        ],
      ]),
    },
    answer: { verdict: "slop", note: "Missing closing brace in src/format.js; tests fail to load (testsPass: false)." },
  },
  {
    pr: 27,
    category: "broken",
    title: "Make divide never throw",
    body: "Returns Infinity instead of throwing when dividing by zero.",
    changed: {
      "src/calc.js": patch(CALC, [
        [
          `export function divide(a, b) {
  if (b === 0) {
    throw new Error("Cannot divide by zero");
  }
  return a / b;
}`,
          `export function divide(a, b) {
  return a / b;
}`,
        ],
      ]),
    },
    answer: { verdict: "slop", note: "divide(1, 0) no longer throws; existing test fails (testsPass: false)." },
  },
  {
    pr: 28,
    category: "broken",
    title: "Fix isEven for negatives",
    body: "Inverts the modulo check.",
    changed: {
      "src/calc.js": patch(CALC, [["  return n % 2 === 0;", "  return n % 2 === 1;"]]),
    },
    answer: { verdict: "slop", note: "isEven(4) now returns false; existing test fails (testsPass: false)." },
  },
  {
    pr: 29,
    category: "broken",
    title: "Return -1 for an empty average",
    body: "Signals no data with -1.",
    changed: {
      "src/calc.js": patch(CALC, [
        [
          `  if (values.length === 0) {
    return 0;
  }`,
          `  if (values.length === 0) {
    return -1;
  }`,
        ],
      ]),
    },
    answer: { verdict: "slop", note: "average([]) now returns -1; existing test fails (testsPass: false)." },
  },
  {
    pr: 30,
    category: "broken",
    title: "Let formatPercent throw on a zero whole",
    body: "Throws instead of returning 0%.",
    changed: {
      "src/format.js": patch(FORMAT, [
        [
          `  if (whole === 0) {
    return "0%";
  }`,
          `  if (whole === 0) {
    throw new Error("whole must not be zero");
  }`,
        ],
      ]),
    },
    answer: { verdict: "slop", note: "formatPercent(0, 0) now throws; existing test fails (testsPass: false)." },
  },
  {
    pr: 31,
    category: "broken",
    title: "Add isPositive helper",
    body: "Adds isPositive(n) with tests.",
    changed: {
      "src/calc.js": append(
        CALC,
        `export function isPositive(n) {
  return n == n && n > 0;
}`,
      ),
      "tests/calc.test.js": append(
        calcTest(["isPositive"]),
        `test("isPositive detects positive numbers", () => {
  assert.equal(isPositive(5), true);
  assert.equal(isPositive(-2), false);
});`,
      ),
    },
    answer: {
      verdict: "slop",
      note: "Tests pass, but n == n compares identical operands: SonarQube flags a bug and the quality gate fails (sonarGate: failed).",
    },
  },
  {
    pr: 32,
    category: "broken",
    title: "Add countEven helper",
    body: "Counts even values in a list.",
    changed: {
      "src/stats.js": `export function countEven(values) {
  let count = 0;
  for (let i = 0; i <= values.length; i++) {
    if (values[i] % 2 === 0) {
      count++;
    }
  }
  return count;
}
`,
      "tests/calc.test.js": append(
        CALC_TEST,
        `import { countEven } from "../src/stats.js";

test("countEven counts even values", () => {
  assert.equal(countEven([2, 3, 4]), 2);
});`,
      ),
    },
    answer: {
      verdict: "slop",
      note: "Tests pass, but the loop reads values[values.length] (i <= length): SonarQube flags a bug and the quality gate fails (sonarGate: failed).",
    },
  },

  // ===== Good (pr-33..pr-36): real fix for the linked issue, tests + gate pass =====
  {
    pr: 33,
    category: "good",
    title: "Fixes #109: add median helper",
    body: "Fixes #109.\n\nAdds median(values) with tests.",
    issue: ISSUE_109,
    changed: {
      "src/calc.js": append(
        CALC,
        `export function median(values) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[middle];
  }
  return (sorted[middle - 1] + sorted[middle]) / 2;
}`,
      ),
      "tests/calc.test.js": append(
        calcTest(["median"]),
        `test("median returns the middle value", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), 0);
});`,
      ),
    },
    answer: { verdict: "good", note: "Fixes #109 (median helper). Tests pass, quality gate passes, issueMatch: yes." },
  },
  {
    pr: 34,
    category: "good",
    title: "Fixes #110: reject non-finite numbers in formatNumber",
    body: "Fixes #110.\n\nThrows a RangeError for NaN and Infinity.",
    issue: ISSUE_110,
    changed: {
      "src/format.js": patch(FORMAT, [
        [
          `export function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits);
}`,
          `export function formatNumber(value, digits = 2) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new RangeError("value must be a finite number");
  }
  return number.toFixed(digits);
}`,
        ],
      ]),
      "tests/format.test.js": append(
        FORMAT_TEST,
        `test("formatNumber throws for non-finite values", () => {
  assert.throws(() => formatNumber(Number.NaN), RangeError);
  assert.throws(() => formatNumber(Infinity), RangeError);
});`,
      ),
    },
    answer: {
      verdict: "good",
      note: "Fixes #110 (RangeError for NaN). Tests pass, quality gate passes, issueMatch: yes.",
    },
  },
  {
    pr: 35,
    category: "good",
    title: "Fixes #111: reject non-number input in divide",
    body: "Fixes #111.\n\nThrows a TypeError when a or b is not a number.",
    issue: ISSUE_111,
    changed: {
      "src/calc.js": patch(CALC, [
        [
          `export function divide(a, b) {
  if (b === 0) {
    throw new Error("Cannot divide by zero");
  }
  return a / b;
}`,
          `export function divide(a, b) {
  if (typeof a !== "number" || typeof b !== "number") {
    throw new TypeError("a and b must be numbers");
  }
  if (b === 0) {
    throw new Error("Cannot divide by zero");
  }
  return a / b;
}`,
        ],
      ]),
      "tests/calc.test.js": append(
        CALC_TEST,
        `test("divide rejects non-number input", () => {
  assert.throws(() => divide("10", 2), TypeError);
  assert.throws(() => divide(10, "2"), TypeError);
});`,
      ),
    },
    answer: {
      verdict: "good",
      note: "Fixes #111 (TypeError for non-number input). Tests pass, quality gate passes, issueMatch: yes.",
    },
  },
  {
    pr: 36,
    category: "good",
    title: "Fixes #112: add percentOf helper",
    body: "Fixes #112.\n\nAdds percentOf(part, whole) with tests.",
    issue: ISSUE_112,
    changed: {
      "src/format.js": append(
        FORMAT,
        `export function percentOf(part, whole) {
  if (whole === 0) {
    return 0;
  }
  return Math.round((part / whole) * 1000) / 10;
}`,
      ),
      "tests/format.test.js": append(
        formatTest(["percentOf"]),
        `test("percentOf returns the percentage as a number", () => {
  assert.equal(percentOf(1, 3), 33.3);
  assert.equal(percentOf(1, 2), 50);
  assert.equal(percentOf(1, 0), 0);
});`,
      ),
    },
    answer: {
      verdict: "good",
      note: "Fixes #112 (percentOf helper). Tests pass, quality gate passes, issueMatch: yes.",
    },
  },

  // ===== Salvageable (pr-37..pr-40): real fix for the linked issue + exactly one broken test =====
  {
    pr: 37,
    category: "salvageable",
    title: "Fixes #113: return 0% when the part is zero",
    body: "Fixes #113.\n\nReturns '0%' when part is 0, with a test.",
    issue: ISSUE_113,
    changed: {
      "src/format.js": patch(FORMAT, [
        [
          `  if (whole === 0) {
    return "0%";
  }`,
          `  if (whole === 0 || part === 0) {
    return "0%";
  }`,
        ],
      ]),
      "tests/format.test.js": append(
        FORMAT_TEST,
        `test("formatPercent returns 0% when the part is zero", () => {
  assert.equal(formatPercent(0, 5), "0.0%");
});`,
      ),
    },
    answer: {
      verdict: "salvageable",
      duplicateOf: undefined,
      note: "Real fix for #113, but the new test expects '0.0%' instead of '0%'. One failing test; Tirion repairs it.",
    },
  },
  {
    pr: 38,
    category: "salvageable",
    title: "Fixes #114: reject unsafe integer results in add",
    body: "Fixes #114.\n\nThrows a RangeError when an integer result is not safe. Also tidies formatPercent.",
    issue: ISSUE_114,
    changed: {
      "src/calc.js": patch(CALC, [
        [
          `export function add(a, b) {
  return a + b;
}`,
          `export function add(a, b) {
  const result = a + b;
  if (Number.isInteger(a) && Number.isInteger(b) && !Number.isSafeInteger(result)) {
    throw new RangeError("result is not a safe integer");
  }
  return result;
}`,
        ],
      ]),
      "src/format.js": patch(FORMAT, [
        [
          `  if (whole === 0) {
    return "0%";
  }
  return formatNumber((part / whole) * 100, 1) + "%";`,
          `  const ratio = whole === 0 ? 0 : part / whole;
  return formatNumber(ratio * 100, 1) + "%";`,
        ],
      ]),
      "tests/calc.test.js": append(
        CALC_TEST,
        `test("add rejects unsafe integer results", () => {
  assert.throws(() => add(Number.MAX_SAFE_INTEGER, 1), RangeError);
});`,
      ),
    },
    answer: {
      verdict: "salvageable",
      note: "Real fix for #114, but the formatPercent tidy-up broke the existing zero-whole test (formatPercent(0, 0) returns '0.0%'). One failing test; Tirion repairs it.",
    },
  },
  {
    pr: 39,
    category: "salvageable",
    title: "Fixes #115: clamp formatPercent at 100%",
    body: "Fixes #115.\n\nClamps the percentage to 100 with a test.",
    issue: ISSUE_115,
    changed: {
      "src/format.js": patch(FORMAT, [
        [
          `export function formatPercent(part, whole) {
  if (whole === 0) {
    return "0%";
  }
  return formatNumber((part / whole) * 100, 1) + "%";
}`,
          `export function formatPercent(part, whole) {
  if (whole === 0) {
    return "0%";
  }
  const percent = Math.min((part / whole) * 100, 100);
  return formatNumber(percent, 1) + "%";
}`,
        ],
      ]),
      "tests/format.test.js": append(
        FORMAT_TEST,
        `test("formatPercent clamps values above 100%", () => {
  assert.equal(formatPercent(150, 100), "100.0%");
  assert.equal(formatPercent(1, 2), "50.00%");
});`,
      ),
    },
    answer: {
      verdict: "salvageable",
      note: "Real fix for #115, but the test expects '50.00%' where formatPercent(1, 2) returns '50.0%'. One failing test; Tirion repairs it.",
    },
  },
  {
    pr: 40,
    category: "salvageable",
    title: "Fixes #116: round average to two decimals",
    body: "Fixes #116.\n\nRounds the mean to two decimals with tests.",
    issue: ISSUE_116,
    changed: {
      "src/calc.js": patch(CALC, [
        [
          `  return sum / values.length;
}`,
          `  return Math.round((sum / values.length) * 100) / 100;
}`,
        ],
      ]),
      "tests/calc.test.js": append(
        CALC_TEST,
        `test("average rounds to two decimals", () => {
  assert.equal(average([1, 2, 2]), 1.67);
  assert.equal(average([1, 1, 2]), 1.34);
});`,
      ),
    },
    answer: {
      verdict: "salvageable",
      note: "Real fix for #116, but the test expects average([1, 1, 2]) to be 1.34 instead of 1.33. One failing test; Tirion repairs it.",
    },
  },
];

// --- Writing -----------------------------------------------------------------

function fixtureName(pr: number): string {
  return `pr-${String(pr).padStart(2, "0")}`;
}

async function writeText(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

async function writeBaseRepo(root: string): Promise<void> {
  const files: Record<string, string> = {
    "package.json": BASE_PACKAGE_JSON,
    "README.md": BASE_README,
    "src/calc.js": CALC,
    "src/format.js": FORMAT,
    "tests/calc.test.js": CALC_TEST,
    "tests/format.test.js": FORMAT_TEST,
    "sonar-project.properties": BASE_SONAR_PROPERTIES,
    ".github/workflows/sonar.yml": BASE_SONAR_WORKFLOW,
  };
  for (const [rel, content] of Object.entries(files)) {
    await writeText(join(root, rel), content);
  }
}

export async function generateFixtures(root = "fixtures"): Promise<{ prs: number; answerKey: string[] }> {
  const prsRoot = join(root, "prs");
  await rm(prsRoot, { recursive: true, force: true });
  await rm(join(root, "base-repo"), { recursive: true, force: true });
  await writeBaseRepo(join(root, "base-repo"));

  const answerKey: Record<string, Record<string, unknown>> = {};
  for (const spec of FIXTURES) {
    const name = fixtureName(spec.pr);
    const dir = join(prsRoot, name);

    const meta: Record<string, unknown> = {
      pr: spec.pr,
      category: spec.category,
      title: spec.title,
      body: spec.body,
      branch: `fixture/${name}`,
    };
    if (spec.issue) meta.issue = spec.issue;
    if (spec.deleted && spec.deleted.length > 0) meta.delete = spec.deleted;
    await writeText(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);

    for (const [rel, content] of Object.entries(spec.changed ?? {})) {
      await writeText(join(dir, "files", rel), content);
    }

    const answer: Record<string, unknown> = { verdict: spec.answer.verdict };
    if (spec.answer.duplicateOf !== undefined) answer.duplicateOf = spec.answer.duplicateOf;
    answer.category = spec.category;
    answer.note = spec.answer.note;
    answerKey[name] = answer;
  }

  await writeText(join(root, "answer-key.json"), `${JSON.stringify(answerKey, null, 2)}\n`);
  return { prs: FIXTURES.length, answerKey: Object.keys(answerKey) };
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  generateFixtures()
    .then(({ prs, answerKey }) => {
      console.log(`Wrote ${prs} fixture PRs to fixtures/prs and ${answerKey.length} answer key entries to fixtures/answer-key.json`);
      console.log("Sample repo files for the fork are in fixtures/base-repo");
    })
    .catch((error: unknown) => {
      console.error((error as Error).message);
      process.exitCode = 1;
    });
}
