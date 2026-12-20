// issueMatch (Person 2): does the PR touch the code that its linked issue is about?
//   "yes"     - a function (or file) named in the issue was changed in source code
//   "partial" - the right file was touched but not the named function, or only tests mention it
//   "no"      - none of the code named in the issue was touched
//   undefined - the issue names no code, so we cannot tell (evidence says so)
// Pure functions: the issue text comes from github.ts (Person 1) or a fixture's meta.json.

import {
  addedLines,
  isSourceFile,
  isTestFile,
  parseUnifiedDiff,
  removedLines,
  type FileDiff,
} from "./diff.ts";

export type LinkedIssue = {
  number: number;
  title: string;
  body: string;
};

export type IssueTargets = {
  files: string[];
  symbols: string[];
};

export type IssueMatchResult = {
  issue: number;
  match: "yes" | "partial" | "no" | undefined;
  targets: IssueTargets;
  /** Named functions that the PR changed in source files. */
  touchedSymbols: string[];
  /** Named files that the PR changed. */
  touchedFiles: string[];
  evidence: string;
};

/** "Fixes #12", "closes #7", "Resolves: #3" -> issue numbers, in order, no duplicates. */
export function linkedIssueNumbers(text: string): number[] {
  const out: number[] = [];
  const pattern = /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\b\s*:?\s*#(\d+)/gi;
  for (const match of text.matchAll(pattern)) {
    const value = Number(match[1]);
    if (Number.isInteger(value) && value > 0 && !out.includes(value)) out.push(value);
  }
  return out;
}

const BUILTIN_OWNERS = new Set([
  "Math", "Number", "Object", "JSON", "console", "assert", "Array", "String", "Promise", "Date",
  "Reflect", "Symbol", "BigInt", "Intl", "process", "os", "path", "fs", "self", "this", "window",
]);

const NOT_SYMBOLS = new Set([
  "if", "for", "while", "switch", "return", "function", "typeof", "new", "catch", "e", "i", "eg", "ie",
  "test", "it", "describe", "expect", "assert", "require", "import", "print", "console", "log",
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "ValueError", "KeyError",
  "Number", "String", "Boolean", "Array", "Object", "Date", "Map", "Set", "Promise", "JSON", "Math",
  "NaN", "Infinity", "null", "undefined", "true", "false", "None", "True", "False",
]);

const FILE_PATTERN = /(?:^|[\s`'"(\[])((?:[\w.-]+\/)*[\w-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|cpp|cc|c|h|hpp|swift|scala|vue|svelte))\b/g;

/** Files and function names that an issue points at. */
export function extractTargets(issue: Pick<LinkedIssue, "title" | "body">): IssueTargets {
  const text = `${issue.title}\n${issue.body}`;
  const files = new Set<string>();
  for (const match of text.matchAll(FILE_PATTERN)) {
    if (match[1]) files.add(match[1]);
  }

  const symbols = new Set<string>();
  // name(  - a call or a definition. Skip Math.round( and friends, keep calc.add(.
  for (const match of text.matchAll(/(?:([A-Za-z_$][\w$]*)\.)?\b([A-Za-z_$][\w$]*)\s?\(/g)) {
    const owner = match[1];
    const name = match[2];
    if (name === undefined || NOT_SYMBOLS.has(name)) continue;
    if (owner !== undefined && BUILTIN_OWNERS.has(owner)) continue;
    // Prose like "Return (part / whole)" has a space before "(" and a capital first letter.
    if (/^[A-Z][a-z]+$/.test(name) && /\s\($/.test(match[0])) continue;
    symbols.add(name);
  }
  // `name` in backticks.
  for (const match of text.matchAll(/`([A-Za-z_$][\w$]*)`/g)) {
    const name = match[1];
    if (name !== undefined && !NOT_SYMBOLS.has(name)) symbols.add(name);
  }
  return { files: [...files], symbols: [...symbols] };
}

function sameFile(changed: string, named: string): boolean {
  const a = changed.replace(/^\.\//, "");
  const b = named.replace(/^\.\//, "");
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Functions whose body a source file's diff changes (blank lines do not count). */
export function touchedFunctions(file: FileDiff): Set<string> {
  const names = new Set<string>();
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.kind === "ctx" || line.text.trim() === "") continue;
      if (line.func !== undefined) names.add(line.func);
    }
  }
  return names;
}

function mentions(lines: string[], symbol: string): boolean {
  const call = new RegExp(`(?:^|[^\\w$.])${escapeRegExp(symbol)}\\s*\\(|\\b${escapeRegExp(symbol)}\\b\\s*[,}]`);
  return lines.some((line) => call.test(line));
}

/** Compare a PR diff with the code its linked issue names. */
export function matchIssue(issue: LinkedIssue, diffOrFiles: string | FileDiff[]): IssueMatchResult {
  const files = typeof diffOrFiles === "string" ? parseUnifiedDiff(diffOrFiles) : diffOrFiles;
  const targets = extractTargets(issue);
  const source = files.filter((file) => isSourceFile(file.path));
  const tests = files.filter((file) => isTestFile(file.path));

  const touchedFiles = targets.files.filter((named) => files.some((file) => sameFile(file.path, named)));
  const sourceHitFiles = targets.files.filter((named) => source.some((file) => sameFile(file.path, named)));

  const touchedSymbols: string[] = [];
  for (const symbol of targets.symbols) {
    const hit = source.some((file) => {
      if (touchedFunctions(file).has(symbol)) return true;
      const changed = [...addedLines(file), ...removedLines(file)].map((line) => line.text);
      return mentions(changed, symbol);
    });
    if (hit) touchedSymbols.push(symbol);
  }

  const testOnlyMention =
    targets.symbols.length > 0 &&
    tests.some((file) => {
      const changed = addedLines(file).map((line) => line.text);
      return targets.symbols.some((symbol) => mentions(changed, symbol));
    });

  const label = `#${issue.number}`;
  const named = [...targets.symbols.map((s) => `${s}()`), ...targets.files].join(", ");
  const changed = files.map((file) => file.path).join(", ") || "nothing";

  let match: IssueMatchResult["match"];
  let evidence: string;
  if (targets.symbols.length === 0 && targets.files.length === 0) {
    match = undefined;
    evidence = `issue ${label} names no function or file, so issueMatch could not tell (PR changes ${changed})`;
  } else if (touchedSymbols.length > 0) {
    match = "yes";
    evidence = `issue ${label} is about ${named}; the PR changes ${touchedSymbols.map((s) => `${s}()`).join(", ")}`;
  } else if (targets.symbols.length === 0 && sourceHitFiles.length > 0) {
    match = "yes";
    evidence = `issue ${label} is about ${named}; the PR changes ${sourceHitFiles.join(", ")}`;
  } else if (sourceHitFiles.length > 0 || testOnlyMention || touchedFiles.length > 0) {
    match = "partial";
    const why = sourceHitFiles.length > 0
      ? `touches ${sourceHitFiles.join(", ")} but not ${targets.symbols.map((s) => `${s}()`).join(", ")}`
      : testOnlyMention
        ? "only changes tests that mention it, not the code itself"
        : `touches ${touchedFiles.join(", ")} but not the code`;
    evidence = `issue ${label} is about ${named}; the PR ${why}`;
  } else {
    match = "no";
    evidence = `issue ${label} is about ${named}, but the PR only changes ${changed}`;
  }

  return { issue: issue.number, match, targets, touchedSymbols, touchedFiles, evidence };
}
