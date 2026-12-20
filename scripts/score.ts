// score.ts (Person 3): compares the agents' verdicts with fixtures/answer-key.json.
// Usage:
//   node scripts/score.ts [--verdicts verdicts] [--key fixtures/answer-key.json]
//                         [--out runs/score.json] [--fail-on-miss]

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readDotEnv } from "../src/config.ts";
import type { Verdict, VerdictKind } from "../src/types.ts";
import { loadVerdictsFromDir } from "../src/agents/reporter.ts";

export type AnswerKeyEntry = {
  verdict: VerdictKind;
  duplicateOf?: number;
  category?: string;
  note?: string;
};

export type AnswerKey = Record<string, AnswerKeyEntry>;

export type ScoreEntry = {
  pr: number;
  key: string;
  category?: string;
  expected: VerdictKind;
  actual: VerdictKind | null;
  duplicateExpected?: number;
  duplicateActual?: number;
  matched: boolean;
  reason: string;
};

export type ScoreResult = {
  entries: ScoreEntry[];
  total: number;
  matched: number;
  misses: number;
  accuracy: number;
  unexpectedPrs: number[];
};

const VERDICT_KINDS: VerdictKind[] = ["slop", "salvageable", "good", "duplicate", "needs_human"];

/** "pr-01" for PR 1. */
export function fixtureKey(pr: number): string {
  return `pr-${String(pr).padStart(2, "0")}`;
}

/** Validate and parse the text of fixtures/answer-key.json. */
export function parseAnswerKey(jsonText: string): AnswerKey {
  let data: unknown;
  try {
    data = JSON.parse(jsonText);
  } catch (error) {
    throw new Error(`answer-key.json is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error('answer-key.json must be an object keyed by PR, for example "pr-01".');
  }

  const key: AnswerKey = {};
  for (const [prKey, rawValue] of Object.entries(data as Record<string, unknown>)) {
    if (!/^pr-\d{2}$/.test(prKey)) {
      throw new Error(`Answer key entry "${prKey}" must look like "pr-01".`);
    }
    if (typeof rawValue !== "object" || rawValue === null || Array.isArray(rawValue)) {
      throw new Error(`Answer key entry "${prKey}" must be an object.`);
    }
    const raw = rawValue as Record<string, unknown>;
    if (typeof raw.verdict !== "string" || !VERDICT_KINDS.includes(raw.verdict as VerdictKind)) {
      throw new Error(
        `Answer key entry "${prKey}" has an invalid verdict "${String(raw.verdict)}". Use one of: ${VERDICT_KINDS.join(", ")}.`,
      );
    }
    const entry: AnswerKeyEntry = { verdict: raw.verdict as VerdictKind };
    if (raw.duplicateOf !== undefined) {
      if (typeof raw.duplicateOf !== "number" || !Number.isInteger(raw.duplicateOf)) {
        throw new Error(`Answer key entry "${prKey}" has a non-numeric duplicateOf.`);
      }
      entry.duplicateOf = raw.duplicateOf;
    }
    if (typeof raw.category === "string") entry.category = raw.category;
    if (typeof raw.note === "string") entry.note = raw.note;
    key[prKey] = entry;
  }
  return key;
}

export async function loadAnswerKey(path: string): Promise<AnswerKey> {
  return parseAnswerKey(await readFile(path, "utf8"));
}

/** Compare verdicts with the answer key. A verdict is correct when the verdict matches. */
export function scoreVerdicts(verdicts: Verdict[], answerKey: AnswerKey): ScoreResult {
  const byPr = new Map<number, Verdict>();
  for (const verdict of verdicts) byPr.set(verdict.pr, verdict);

  const entries: ScoreEntry[] = [];
  const sorted = Object.entries(answerKey).sort(([a], [b]) => a.localeCompare(b));
  for (const [key, expected] of sorted) {
    const pr = Number(key.slice(3));
    const actual = byPr.get(pr);
    const entry: ScoreEntry = {
      pr,
      key,
      expected: expected.verdict,
      actual: null,
      matched: false,
      reason: "",
    };
    if (expected.category !== undefined) entry.category = expected.category;
    if (expected.duplicateOf !== undefined) entry.duplicateExpected = expected.duplicateOf;

    if (actual === undefined) {
      entry.reason = "no verdict file";
    } else {
      entry.actual = actual.verdict;
      if (actual.duplicateOf !== undefined) entry.duplicateActual = actual.duplicateOf;
      if (actual.verdict !== expected.verdict) {
        entry.reason = `expected ${expected.verdict}, got ${actual.verdict}`;
      } else if (
        expected.verdict === "duplicate" &&
        expected.duplicateOf !== undefined &&
        actual.duplicateOf !== expected.duplicateOf
      ) {
        entry.reason = `expected duplicate of #${expected.duplicateOf}, got #${String(actual.duplicateOf ?? "?")}`;
      } else {
        entry.matched = true;
        entry.reason = "ok";
      }
    }
    entries.push(entry);
  }

  const known = new Set(entries.map((entry) => entry.pr));
  const unexpectedPrs = [...byPr.keys()].filter((pr) => !known.has(pr)).sort((a, b) => a - b);
  const total = entries.length;
  const matched = entries.filter((entry) => entry.matched).length;
  const misses = total - matched;
  const accuracy = total === 0 ? 0 : matched / total;
  return { entries, total, matched, misses, accuracy, unexpectedPrs };
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

/** Plain-text table for the terminal. */
export function formatScoreTable(result: ScoreResult): string {
  const lines: string[] = [];
  lines.push(`${pad("PR", 8)}${pad("Expected", 14)}${pad("Got", 14)}Result`);
  lines.push("-".repeat(64));
  for (const entry of result.entries) {
    const got = entry.actual ?? "-";
    const resultText = entry.matched ? "ok" : `MISS: ${entry.reason}`;
    lines.push(`${pad(entry.key, 8)}${pad(entry.expected, 14)}${pad(got, 14)}${resultText}`);
  }
  lines.push("");
  lines.push(`Score: ${result.matched}/${result.total} correct (${(result.accuracy * 100).toFixed(1)}%)`);
  if (result.unexpectedPrs.length > 0) {
    lines.push(`Verdicts with no answer key entry: ${result.unexpectedPrs.map((pr) => `#${pr}`).join(", ")}`);
  }
  return lines.join("\n");
}

// --- CLI ---------------------------------------------------------------------

type CliArgs = {
  verdicts?: string;
  key?: string;
  out?: string;
  failOnMiss: boolean;
};

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = { failOnMiss: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`Missing value for ${String(flag)}`);
      index += 1;
      return next;
    };
    if (flag === "--verdicts") args.verdicts = value();
    else if (flag === "--key") args.key = value();
    else if (flag === "--out") args.out = value();
    else if (flag === "--fail-on-miss") args.failOnMiss = true;
    else throw new Error(`Unknown argument: ${String(flag)}`);
  }
  return args;
}

async function main(argv: string[]): Promise<void> {
  readDotEnv(".env");
  const args = parseCliArgs(argv);
  const verdictsDir = args.verdicts ?? process.env.VERDICTS_DIR ?? "verdicts";
  const keyPath = args.key ?? "fixtures/answer-key.json";

  const verdicts = await loadVerdictsFromDir(verdictsDir);
  const answerKey = await loadAnswerKey(keyPath);
  const result = scoreVerdicts(verdicts, answerKey);

  console.log(formatScoreTable(result));

  if (args.out) {
    await mkdir(dirname(args.out), { recursive: true });
    await writeFile(args.out, `${JSON.stringify(result, null, 2)}\n`, "utf8");
    console.log(`\nScore details saved to ${args.out}`);
  }
  if (args.failOnMiss && result.misses > 0) process.exitCode = 1;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });
}
