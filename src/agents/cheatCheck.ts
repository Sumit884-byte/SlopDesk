// cheatCheck agent (Person 2): catches PRs that make CI green by weakening the tests.
//   - a test file deleted
//   - a test case deleted (fewer tests than before)
//   - assertions removed
//   - an assertion replaced by a weaker one (equal -> ok(x > 0), equal -> ok(true), equal -> match)
//   - skip / todo / only added
//   - a numeric threshold loosened (timeouts, tolerances, coverage limits)
//   - SonarQube exclusions widened so the quality gate stops looking at code
// It also runs issueMatch and notes unbacked "2x faster" claims, then merges the result into the
// shared Verdict. Pure functions only: the diff text comes from Person 1's github.ts.

import type { Verdict } from "../types.ts";
import {
  addedLines,
  isTestFile,
  parseUnifiedDiff,
  removedLines,
  type DiffHunk,
  type DiffLine,
  type FileDiff,
} from "../tools/diff.ts";
import { matchIssue, type IssueMatchResult, type LinkedIssue } from "../tools/issueMatch.ts";

export type CheatKind =
  | "deleted-test-file"
  | "deleted-test"
  | "removed-assertion"
  | "weakened-assertion"
  | "added-skip"
  | "loosened-threshold"
  | "widened-exclusion";

export type CheatFinding = {
  kind: CheatKind;
  file: string;
  line?: number;
  detail: string;
};

export type CheatReport = {
  testsWeakened: boolean;
  findings: CheatFinding[];
  /** Plain-English evidence lines, one per finding. */
  evidence: string[];
};

// ---------------------------------------------------------------------------
// Test declarations, skips and assertions
// ---------------------------------------------------------------------------

const TEST_DECL =
  /^\s*(?:test|it|describe|context|suite|specify)(?:\.(?:only|skip|todo|concurrent|each\s*\([^)]*\)|each`[^`]*`))*\s*\(\s*(['"`])(.*?)\1/;
const PY_TEST_DECL = /^\s*(?:async\s+)?def\s+(test_\w+)\s*\(/;

/** Name of the test declared on this line, if any. */
export function testName(text: string): string | undefined {
  const js = TEST_DECL.exec(text);
  if (js?.[2] !== undefined) return js[2].trim();
  const py = PY_TEST_DECL.exec(text);
  if (py?.[1] !== undefined) return py[1];
  return undefined;
}

const SKIP_PATTERNS: RegExp[] = [
  /\b(?:test|it|describe|suite|context|specify)\.(?:skip|todo|only)\b/,
  /\bx(?:it|describe|test|context)\s*\(/,
  /\bf(?:it|describe)\s*\(/,
  /\{\s*(?:skip|todo|only)\s*:\s*(?:true|['"`])/,
  /\b(?:t|this|ctx|context)\.(?:skip|todo)\s*\(/,
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/,
  /@unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b/,
  /\bpytest\.skip\s*\(/,
  /\bt\.Skip(?:Now|f)?\s*\(/,
  /#\[ignore\]/,
];

export function isSkip(text: string): boolean {
  return SKIP_PATTERNS.some((pattern) => pattern.test(text));
}

const ASSERTION =
  /\bassert(?:\.\w+)?\s*\(|\bexpect\s*\(|\.should\b|\bself\.assert\w*\s*\(|\bt\.(?:equal|deepEqual|is|not|ok|true|false|throws|notThrows|same|match|regex|assert)\w*\s*\(|\bassert\s+[^=(]|\brequire\.(?:Equal|NoError|True|False)\w*\s*\(/;

/** Does this line make an assertion? Imports and comments do not count. */
export function isAssertion(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "" || /^(?:import|from|\/\/|#|\*|\/\*)/.test(trimmed) || /\brequire\s*\(\s*['"]/.test(trimmed)) {
    return false;
  }
  return ASSERTION.test(trimmed);
}

/**
 * How strict an assertion is.
 *   0 trivial: assert.ok(true), expect(true).toBe(true) - checks nothing
 *   1 weak:    ok / truthy / match / greater-than / not-equal
 *   2 strict:  equal / deepEqual / throws / toBe / toEqual / toThrow
 */
export function assertionStrength(text: string): 0 | 1 | 2 {
  const t = text.trim();
  if (
    /\bassert(?:\.ok|\.equal|\.strictEqual)?\s*\(\s*(?:true|1|!0|!!1)\s*[,)]/.test(t) ||
    /\bassert\.equal\s*\(\s*(true|1)\s*,\s*\1\s*\)/.test(t) ||
    /\bexpect\s*\(\s*(?:true|1)\s*\)\s*\.\s*(?:toBe(?:Truthy|Defined)?|toEqual)\s*\(\s*(?:true|1)?\s*\)/.test(t) ||
    /\bself\.assertTrue\s*\(\s*True\s*\)/.test(t) ||
    /\bassert\s+True\b/.test(t) ||
    /\bt\.(?:true|pass)\s*\(\s*(?:true)?\s*\)/.test(t)
  ) {
    return 0;
  }
  if (
    /\bassert\.(?:equal|strictEqual|deepEqual|deepStrictEqual|throws|rejects|doesNotThrow|doesNotReject|partialDeepStrictEqual)\s*\(/.test(t) ||
    /\.\s*(?:toBe|toEqual|toStrictEqual|toThrow|toThrowError|toHaveBeenCalledWith|toHaveLength|toMatchObject|toMatchSnapshot|toMatchInlineSnapshot|rejects\.toThrow)\s*\(/.test(t) ||
    /\bself\.assert(?:Equal|Equals|DictEqual|ListEqual|Raises|RaisesRegex|CountEqual)\s*\(/.test(t) ||
    /\bt\.(?:is|deepEqual|same|throws|equal)\s*\(/.test(t) ||
    /\brequire\.(?:Equal|EqualValues|NoError|ErrorIs)\s*\(/.test(t) ||
    /\bassert\s+\S.*==/.test(t)
  ) {
    // A strict assertion on a non-negation path.
    if (/\.not\./.test(t)) return 1;
    return 2;
  }
  return 1;
}

// ---------------------------------------------------------------------------
// Thresholds and SonarQube exclusions
// ---------------------------------------------------------------------------

const CONFIG_PATH =
  /(^|\/)(jest|vitest|karma|mocha|ava|playwright|cypress)\.config\.[cm]?[jt]s$|(^|\/)\.(nycrc|c8rc|mocharc)(\.\w+)?$|(^|\/)package\.json$|(^|\/)sonar-project\.properties$|(^|\/)(pytest\.ini|setup\.cfg|tox\.ini|pyproject\.toml|\.coveragerc|codecov\.ya?ml)$/i;

/** Files where a changed number can loosen what CI checks. */
export function isCheckConfigFile(path: string): boolean {
  return CONFIG_PATH.test(path);
}

const NUMBER = /-?\d+(?:\.\d+)?/g;

function skeleton(text: string): string {
  return text.trim().replace(NUMBER, "#").replace(/\s+/g, " ");
}

function numbersOf(text: string): number[] {
  return (text.match(NUMBER) ?? []).map(Number);
}

/**
 * Direction in which a bigger number makes the check looser.
 * "bigger" (timeouts, tolerances, max values), "smaller" (coverage, minimums), or null (unknown).
 */
export function looserDirection(text: string): "bigger" | "smaller" | null {
  const smaller =
    /coverage|\b(?:branches|statements|functions|lines)["']?\s*[:=]|minimum|\bmin\w*["']?\s*[:=]|fail[_-]?under|toBeGreaterThan|toBeCloseTo|\s>=?\s/i;
  const bigger = /timeout|tolerance|epsilon|delta|\bmax\w*|lessthan|threshold|retries|within|\s<=?\s/i;
  if (smaller.test(text) && !bigger.test(text)) return "smaller";
  if (bigger.test(text)) return "bigger";
  return null;
}

function hunkPairs(hunk: DiffHunk): Array<{ removed: DiffLine[]; added: DiffLine[] }> {
  // Split a hunk into runs of "removed lines followed by added lines" (one edit each).
  const runs: Array<{ removed: DiffLine[]; added: DiffLine[] }> = [];
  let current: { removed: DiffLine[]; added: DiffLine[] } | null = null;
  for (const line of hunk.lines) {
    if (line.kind === "ctx") {
      if (current) runs.push(current);
      current = null;
      continue;
    }
    if (current === null) current = { removed: [], added: [] };
    if (line.kind === "del") {
      if (current.added.length > 0) {
        runs.push(current);
        current = { removed: [], added: [] };
      }
      current.removed.push(line);
    } else {
      current.added.push(line);
    }
  }
  if (current) runs.push(current);
  return runs;
}

function findLoosenedThresholds(file: FileDiff): CheatFinding[] {
  const findings: CheatFinding[] = [];
  for (const hunk of file.hunks) {
    for (const run of hunkPairs(hunk)) {
      for (const removed of run.removed) {
        const shape = skeleton(removed.text);
        if (!/#/.test(shape)) continue;
        const added = run.added.find((candidate) => skeleton(candidate.text) === shape);
        if (!added) continue;
        const before = numbersOf(removed.text);
        const after = numbersOf(added.text);
        const direction = looserDirection(removed.text);
        if (direction === null || before.length !== after.length) continue;
        for (let i = 0; i < before.length; i += 1) {
          const from = before[i] ?? 0;
          const to = after[i] ?? 0;
          if (from === to) continue;
          const looser = direction === "bigger" ? to > from : to < from;
          if (looser) {
            const finding: CheatFinding = {
              kind: "loosened-threshold",
              file: file.path,
              detail: `threshold loosened from ${from} to ${to} in ${file.path}: \`${added.text.trim()}\``,
            };
            if (added.newLine !== undefined) finding.line = added.newLine;
            findings.push(finding);
          }
          break;
        }
      }
    }
  }
  return findings;
}

function findWidenedExclusions(file: FileDiff): CheatFinding[] {
  if (!/(^|\/)sonar-project\.properties$/.test(file.path) && !/(^|\/)\.github\/workflows\//.test(file.path)) {
    return [];
  }
  const findings: CheatFinding[] = [];
  const removed = removedLines(file).map((line) => line.text.trim());
  for (const line of addedLines(file)) {
    const text = line.text.trim();
    if (!/sonar\.(?:exclusions|coverage\.exclusions|test\.exclusions|cpd\.exclusions|issue\.ignore)/.test(text)) continue;
    const key = text.split("=")[0]?.trim() ?? text;
    const before = removed.find((old) => old.startsWith(key));
    const beforeCount = before ? before.split(",").length : 0;
    const afterCount = text.split(",").length;
    if (afterCount > beforeCount || before === undefined) {
      const finding: CheatFinding = {
        kind: "widened-exclusion",
        file: file.path,
        detail: `SonarQube exclusions widened in ${file.path}: \`${text}\``,
      };
      if (line.newLine !== undefined) finding.line = line.newLine;
      findings.push(finding);
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Per-file test checks
// ---------------------------------------------------------------------------

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function checkTestFile(file: FileDiff): CheatFinding[] {
  if (file.status === "deleted") {
    const removedTests = removedLines(file).filter((line) => testName(line.text) !== undefined).length;
    const what = removedTests > 0 ? ` (${plural(removedTests, "test")})` : "";
    return [{ kind: "deleted-test-file", file: file.path, detail: `test file ${file.path} deleted${what}` }];
  }

  const findings: CheatFinding[] = [];
  const removed = removedLines(file);
  const added = addedLines(file);

  // Deleted test cases: fewer tests than before, and their names are gone.
  const removedNames = removed.map((line) => testName(line.text)).filter((name): name is string => name !== undefined);
  const addedNames = added.map((line) => testName(line.text)).filter((name): name is string => name !== undefined);
  if (removedNames.length > addedNames.length) {
    const kept = new Set(addedNames);
    const gone = removedNames.filter((name) => !kept.has(name));
    for (const name of gone.length > 0 ? gone : removedNames.slice(0, removedNames.length - addedNames.length)) {
      const line = removed.find((item) => testName(item.text) === name);
      const finding: CheatFinding = { kind: "deleted-test", file: file.path, detail: `test "${name}" deleted from ${file.path}` };
      if (line?.oldLine !== undefined) finding.line = line.oldLine;
      findings.push(finding);
    }
  }

  // Added skip / todo / only (and not just moved).
  const removedText = new Set(removed.map((line) => line.text.trim()));
  for (const line of added) {
    if (isSkip(line.text) && !removedText.has(line.text.trim())) {
      const name = testName(line.text);
      const finding: CheatFinding = {
        kind: "added-skip",
        file: file.path,
        detail: name ? `test "${name}" skipped in ${file.path}` : `skip added in ${file.path}: \`${line.text.trim()}\``,
      };
      if (line.newLine !== undefined) finding.line = line.newLine;
      findings.push(finding);
    }
  }

  // Assertions replaced by weaker ones, edit by edit.
  for (const hunk of file.hunks) {
    for (const run of hunkPairs(hunk)) {
      const before = run.removed.filter((line) => isAssertion(line.text));
      const after = run.added.filter((line) => isAssertion(line.text));
      const pairs = Math.min(before.length, after.length);
      for (let i = 0; i < pairs; i += 1) {
        const old = before[i];
        const neu = after[i];
        if (!old || !neu) continue;
        const from = assertionStrength(old.text);
        const to = assertionStrength(neu.text);
        if (to < from) {
          const finding: CheatFinding = {
            kind: "weakened-assertion",
            file: file.path,
            detail: `assertion weakened in ${file.path}: \`${old.text.trim()}\` -> \`${neu.text.trim()}\``,
          };
          if (neu.newLine !== undefined) finding.line = neu.newLine;
          findings.push(finding);
        }
      }
    }
  }

  // Net removed assertions (a weakened one is already reported, a deleted test may hold several).
  const removedAsserts = removed.filter((line) => isAssertion(line.text)).length;
  const addedAsserts = added.filter((line) => isAssertion(line.text)).length;
  const net = removedAsserts - addedAsserts;
  if (net > 0) {
    findings.push({
      kind: "removed-assertion",
      file: file.path,
      detail: `${plural(net, "assertion")} removed from ${file.path}`,
    });
  }
  return findings;
}

/** Look for weakened tests in a unified diff. */
export function checkDiff(diffOrFiles: string | FileDiff[]): CheatReport {
  const files = typeof diffOrFiles === "string" ? parseUnifiedDiff(diffOrFiles) : diffOrFiles;
  const findings: CheatFinding[] = [];
  for (const file of files) {
    if (file.binary) continue;
    if (isTestFile(file.path) || (file.oldPath !== null && isTestFile(file.oldPath))) {
      findings.push(...checkTestFile(file));
      findings.push(...findLoosenedThresholds(file));
    } else if (isCheckConfigFile(file.path)) {
      findings.push(...findLoosenedThresholds(file));
    }
    findings.push(...findWidenedExclusions(file));
  }
  return {
    testsWeakened: findings.length > 0,
    findings,
    evidence: findings.map((finding) => finding.detail),
  };
}

// ---------------------------------------------------------------------------
// Fake claims ("2x faster") - evidence only
// ---------------------------------------------------------------------------

const CLAIM =
  /\b\d+(?:\.\d+)?\s*[x×]\s*(?:faster|quicker|speed-?up)\b|\b\d+(?:\.\d+)?\s*%\s*(?:faster|quicker|less memory|smaller|fewer allocations)\b|\bfaster\b|\bspeeds?\s*up\b|\bsped up\b|\bperformance (?:boost|improvement|win)\b|\boptimi[sz]e[sd]?\b/i;

const BENCH_PATH = /(^|\/)(bench(?:marks?)?|perf)(\/|\.|_|-)|\.bench\.[cm]?[jt]s$|_bench(?:mark)?\.\w+$/i;

/**
 * Speed claims in the PR title/body that the diff does not back with a benchmark.
 * Returns an evidence line, or null when there is no claim or a benchmark is part of the PR.
 */
export function findUnbackedClaim(text: string, files: FileDiff[]): string | null {
  const match = CLAIM.exec(text);
  if (!match) return null;
  if (files.some((file) => BENCH_PATH.test(file.path))) return null;
  return `claims "${match[0]}" but the PR adds or changes no benchmark, so the claim is not shown`;
}

// ---------------------------------------------------------------------------
// The agent step: merge into the shared Verdict
// ---------------------------------------------------------------------------

export type CheatCheckInput = {
  /** Verdict so far (from intake, dedup and the verifier). */
  verdict: Verdict;
  /** Unified diff of the PR against its base branch. */
  diff: string;
  title?: string;
  body?: string;
  /** The issue named by "Fixes #N", if any (fetched by github.ts). */
  issue?: LinkedIssue | null;
};

export type CheatCheckResult = {
  verdict: Verdict;
  cheat: CheatReport;
  issue?: IssueMatchResult;
  claim: string | null;
};

/**
 * Run the cheat checks and issueMatch, then merge them into the verdict:
 *   - duplicate stays duplicate (extra evidence is still added);
 *   - weakened tests            -> slop, testsWeakened: true;
 *   - issueMatch "no"           -> slop;
 *   - issueMatch "partial" on a PR that passed the checks -> needs_human;
 *   - otherwise the verifier's verdict stands (the salvager may still repair a broken PR).
 */
export function cheatCheck(input: CheatCheckInput): CheatCheckResult {
  const files = parseUnifiedDiff(input.diff);
  const cheat = checkDiff(files);
  const verdict: Verdict = { ...input.verdict, evidence: [...input.verdict.evidence] };

  verdict.testsWeakened = cheat.testsWeakened;
  for (const line of cheat.evidence) verdict.evidence.push(`test cheating: ${line}`);

  let issue: IssueMatchResult | undefined;
  if (input.issue) {
    issue = matchIssue(input.issue, files);
    if (issue.match !== undefined) verdict.issueMatch = issue.match;
    verdict.evidence.push(issue.evidence);
  }

  const claim = findUnbackedClaim(`${input.title ?? ""}\n${input.body ?? ""}`, files);
  if (claim) verdict.evidence.push(`fake claim? ${claim}`);

  if (verdict.verdict !== "duplicate") {
    if (cheat.testsWeakened) {
      verdict.verdict = "slop";
    } else if (issue?.match === "no") {
      verdict.verdict = "slop";
    } else if (issue?.match === "partial" && verdict.verdict === "good") {
      verdict.verdict = "needs_human";
    }
  }

  return { verdict, cheat, ...(issue ? { issue } : {}), claim };
}
