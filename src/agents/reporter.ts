// Reporter agent (Person 3): turns verdicts into the morning report and the
// Discord message. Run it directly to rebuild the report from verdicts/:
//   node src/agents/reporter.ts [--verdicts verdicts] [--out runs/morning-report.md]
//                                [--notes notes.txt] [--date 2026-12-20] [--discord]

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readDotEnv } from "../config.ts";
import type { Verdict } from "../types.ts";

export type SlopCategory = "duplicate" | "cheating" | "broken" | "wrong-issue" | "other";

export type MorningSummary = {
  total: number;
  slop: number;
  duplicates: number;
  cheating: number;
  broken: number;
  wrongIssue: number;
  otherSlop: number;
  salvaged: number;
  good: number;
  needsHuman: number;
};

export type ReportInput = {
  verdicts: Verdict[];
  /** Things that went wrong during the night (shown in "What went wrong"). */
  notes?: string[];
  /** Report date (YYYY-MM-DD). Defaults to today in `timezone`. */
  date?: string;
  generatedAt?: Date;
  timezone?: string;
  /** Path shown in the Discord message ("Full report: ..."). */
  reportPath?: string;
};

export type FetchResponse = {
  ok: boolean;
  status: number;
  text?(): Promise<string>;
};

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<FetchResponse>;

export const DISCORD_MAX_LENGTH = 2000;
const EVIDENCE_CLIP = 180;
const DISCORD_WEBHOOK_PREFIX = "https://discord.com/api/webhooks/";

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function clip(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

/** Date string (YYYY-MM-DD) in the given timezone. Falls back to local time for bad timezones. */
export function reportDate(when: Date, timezone: string): string {
  const options: Intl.DateTimeFormatOptions = { year: "numeric", month: "2-digit", day: "2-digit" };
  try {
    return new Intl.DateTimeFormat("en-CA", { ...options, timeZone: timezone }).format(when);
  } catch {
    return new Intl.DateTimeFormat("en-CA", options).format(when);
  }
}

export function isSlop(verdict: Verdict): boolean {
  return verdict.verdict === "slop" || verdict.verdict === "duplicate";
}

/** A salvageable PR is delivered only if Tirion's branch exists and SonarQube (and tests) passed. */
export function isSalvaged(verdict: Verdict): boolean {
  return (
    verdict.verdict === "salvageable" &&
    typeof verdict.salvageBranch === "string" &&
    verdict.salvageBranch !== "" &&
    verdict.sonarGate === "passed" &&
    verdict.testsPass !== false
  );
}

/** Why was this PR marked slop? The first clear reason wins. */
export function classifyVerdict(verdict: Verdict): SlopCategory {
  if (verdict.verdict === "duplicate") return "duplicate";
  if (verdict.testsWeakened === true) return "cheating";
  if (verdict.testsPass === false) return "broken";
  if (verdict.sonarGate === "failed") return "broken";
  if (verdict.issueMatch === "no" || verdict.issueMatch === "partial") return "wrong-issue";
  return "other";
}

export function summarize(verdicts: Verdict[]): MorningSummary {
  const summary: MorningSummary = {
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
  };

  for (const verdict of verdicts) {
    summary.total += 1;
    if (verdict.verdict === "duplicate") {
      summary.duplicates += 1;
      summary.slop += 1;
    } else if (verdict.verdict === "slop") {
      summary.slop += 1;
      const category = classifyVerdict(verdict);
      if (category === "cheating") summary.cheating += 1;
      else if (category === "broken") summary.broken += 1;
      else if (category === "wrong-issue") summary.wrongIssue += 1;
      else summary.otherSlop += 1;
    } else if (verdict.verdict === "good") {
      summary.good += 1;
    } else if (isSalvaged(verdict)) {
      summary.salvaged += 1;
    } else {
      // "needs_human", or a "salvageable" PR whose repair did not pass the checks.
      summary.needsHuman += 1;
    }
  }
  return summary;
}

export function summaryLine(summary: MorningSummary): string {
  const slopParts: string[] = [];
  if (summary.duplicates > 0) slopParts.push(plural(summary.duplicates, "duplicate"));
  if (summary.cheating > 0) slopParts.push(`${summary.cheating} test cheating`);
  if (summary.wrongIssue > 0) slopParts.push(`${summary.wrongIssue} wrong issue`);
  if (summary.broken > 0) slopParts.push(`${summary.broken} broken`);
  if (summary.otherSlop > 0) slopParts.push(`${summary.otherSlop} other slop`);

  const slopText =
    summary.slop === 0
      ? "no slop"
      : `${summary.slop} slop${slopParts.length > 0 ? ` (${slopParts.join(", ")})` : ""}`;

  const bits: string[] = [slopText];
  if (summary.salvaged > 0) bits.push(`${summary.salvaged} salvaged by Tirion (SonarQube passed)`);
  if (summary.good > 0) bits.push(`${summary.good} good`);
  bits.push(summary.needsHuman === 1 ? "1 needs you" : `${summary.needsHuman} need you`);
  return `${plural(summary.total, "PR")} came in overnight: ${bits.join(", ")}.`;
}

function firstEvidence(verdict: Verdict): string {
  const first = verdict.evidence.find((item) => item.trim() !== "");
  return first === undefined ? "" : clip(first, EVIDENCE_CLIP);
}

function evidenceSuffix(verdict: Verdict): string {
  const text = firstEvidence(verdict);
  return text === "" ? "" : ` — ${text}`;
}

function needsReason(verdict: Verdict, fallback: string): string {
  const text = firstEvidence(verdict);
  if (text !== "") return text;
  return fallback;
}

function isNeedsHuman(verdict: Verdict): boolean {
  if (verdict.verdict === "needs_human") return true;
  return verdict.verdict === "salvageable" && !isSalvaged(verdict);
}

function pushCategory(
  lines: string[],
  title: string,
  items: Verdict[],
  lineFor: (verdict: Verdict) => string,
): void {
  if (items.length === 0) return;
  lines.push(`### ${title} (${items.length})`, "");
  for (const verdict of items) lines.push(`- ${lineFor(verdict)}`);
  lines.push("");
}

function sortedVerdicts(verdicts: Verdict[]): Verdict[] {
  return [...verdicts].sort((a, b) => a.pr - b.pr);
}

/** Build the full markdown morning report. */
export function buildMorningReport(input: ReportInput): string {
  const generatedAt = input.generatedAt ?? new Date();
  const timezone = input.timezone ?? "Asia/Kolkata";
  const date = input.date ?? reportDate(generatedAt, timezone);
  const verdicts = sortedVerdicts(input.verdicts);
  const summary = summarize(verdicts);

  const lines: string[] = [];
  lines.push(`# Morning report — Slop Desk — ${date}`, "");
  lines.push(
    `Good morning. Slop Desk triaged **${plural(summary.total, "pull request")}** while you were asleep.`,
    "",
  );
  lines.push(`**${summaryLine(summary)}**`, "");

  lines.push("## Results", "", "| Result | PRs |", "| :--- | ---: |");
  lines.push(`| Slop (total) | ${summary.slop} |`);
  lines.push(`| — Duplicates | ${summary.duplicates} |`);
  lines.push(`| — Test cheating | ${summary.cheating} |`);
  lines.push(`| — Wrong issue | ${summary.wrongIssue} |`);
  lines.push(`| — Broken | ${summary.broken} |`);
  if (summary.otherSlop > 0) lines.push(`| — Other slop | ${summary.otherSlop} |`);
  lines.push(`| Salvaged by Tirion (SonarQube passed) | ${summary.salvaged} |`);
  lines.push(`| Good | ${summary.good} |`);
  lines.push(`| Needs you | ${summary.needsHuman} |`, "");

  const slop = verdicts.filter(isSlop);
  if (slop.length > 0) {
    lines.push("## Slop", "");
    const slopVerdicts = slop.filter((verdict) => verdict.verdict === "slop");
    pushCategory(lines, "Duplicates", slop.filter((verdict) => verdict.verdict === "duplicate"), (verdict) =>
      `**#${verdict.pr}** — duplicate of #${verdict.duplicateOf ?? "?"}`,
    );
    pushCategory(
      lines,
      "Test cheating",
      slopVerdicts.filter((verdict) => classifyVerdict(verdict) === "cheating"),
      (verdict) => `**#${verdict.pr}**${evidenceSuffix(verdict) || " — weakened tests"}`,
    );
    pushCategory(
      lines,
      "Wrong issue",
      slopVerdicts.filter((verdict) => classifyVerdict(verdict) === "wrong-issue"),
      (verdict) => `**#${verdict.pr}**${evidenceSuffix(verdict) || " — does not touch the code of the linked issue"}`,
    );
    pushCategory(
      lines,
      "Broken",
      slopVerdicts.filter((verdict) => classifyVerdict(verdict) === "broken"),
      (verdict) => `**#${verdict.pr}**${evidenceSuffix(verdict) || " — checks failed"}`,
    );
    pushCategory(
      lines,
      "Other slop",
      slopVerdicts.filter((verdict) => classifyVerdict(verdict) === "other"),
      (verdict) => `**#${verdict.pr}**${evidenceSuffix(verdict) || " — no reason recorded"}`,
    );
  }

  const salvaged = verdicts.filter(isSalvaged);
  if (salvaged.length > 0) {
    lines.push(`## Salvaged by Tirion (SonarQube passed) (${salvaged.length})`, "");
    for (const verdict of salvaged) {
      lines.push(`- **#${verdict.pr}** — branch \`${verdict.salvageBranch ?? "?"}\`${evidenceSuffix(verdict)}`);
    }
    lines.push("");
  }

  const good = verdicts.filter((verdict) => verdict.verdict === "good");
  if (good.length > 0) {
    lines.push(`## Good (${good.length})`, "");
    for (const verdict of good) {
      lines.push(`- **#${verdict.pr}**${evidenceSuffix(verdict) || " — all checks passed"}`);
    }
    lines.push("");
  }

  const needs = verdicts.filter(isNeedsHuman);
  if (needs.length > 0) {
    lines.push(`## Needs you (${needs.length})`, "");
    for (const verdict of needs) {
      const reason =
        verdict.verdict === "salvageable"
          ? needsReason(verdict, "salvage did not pass all checks")
          : needsReason(verdict, "no reason recorded");
      lines.push(`- **#${verdict.pr}** — ${reason}`);
    }
    lines.push("");
  }

  lines.push("## What went wrong", "");
  const notes = (input.notes ?? []).map((note) => note.trim()).filter((note) => note !== "");
  if (notes.length === 0) {
    lines.push("Nothing broke. The night shift ran clean.");
  } else {
    for (const note of notes) lines.push(`- ${note}`);
  }
  lines.push("");
  lines.push(`_Generated at ${generatedAt.toISOString()} by Slop Desk._`);
  return `${lines.join("\n")}\n`;
}

/** Short version for Discord (2000 characters max, including the heading). */
export function buildDiscordMessage(input: ReportInput): string {
  const generatedAt = input.generatedAt ?? new Date();
  const timezone = input.timezone ?? "Asia/Kolkata";
  const date = input.date ?? reportDate(generatedAt, timezone);
  const verdicts = sortedVerdicts(input.verdicts);
  const summary = summarize(verdicts);

  const lines: string[] = [];
  lines.push(`**Slop Desk — morning report (${date})**`);
  lines.push(summaryLine(summary));

  const needs = verdicts.filter(isNeedsHuman);
  if (needs.length > 0) {
    const shown = needs
      .slice(0, 5)
      .map((verdict) => `#${verdict.pr} (${needsReason(verdict, "no reason recorded")})`);
    const more = needs.length > 5 ? ` +${needs.length - 5} more` : "";
    lines.push(`**Needs you:** ${shown.join(", ")}${more}`);
  }

  const notes = (input.notes ?? []).map((note) => note.trim()).filter((note) => note !== "");
  const shownNotes = notes.slice(0, 3).map((note) => clip(note, 160));
  const moreNotes = notes.length > 3 ? ` (+${notes.length - 3} more)` : "";
  lines.push(`**What went wrong:** ${shownNotes.length > 0 ? `${shownNotes.join("; ")}${moreNotes}` : "nothing"}`);
  lines.push(`**Full report:** \`${input.reportPath ?? "runs/morning-report.md"}\``);

  return truncate(lines.join("\n"), DISCORD_MAX_LENGTH);
}

/** POST the message to a Discord webhook. Throws when Discord rejects it. */
export async function sendDiscordMessage(
  webhookUrl: string,
  content: string,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<void> {
  if (!webhookUrl.startsWith(DISCORD_WEBHOOK_PREFIX)) {
    throw new Error("DISCORD_WEBHOOK_URL must start with https://discord.com/api/webhooks/");
  }
  if (content.trim() === "") {
    throw new Error("Refusing to send an empty Discord message.");
  }
  const response = await fetchImpl(webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: truncate(content, DISCORD_MAX_LENGTH), allowed_mentions: { parse: [] } }),
  });
  if (!response.ok) {
    let detail = "";
    try {
      if (response.text) detail = await response.text();
    } catch {
      detail = "";
    }
    const suffix = detail !== "" ? `: ${clip(detail, 200)}` : "";
    throw new Error(`Discord webhook failed with HTTP ${response.status}${suffix}`);
  }
}

/** Read every *.json file in a verdicts folder, sorted by PR number. */
export async function loadVerdictsFromDir(dir: string): Promise<Verdict[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.toLowerCase().endsWith(".json"));
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") return [];
    throw error;
  }

  const verdicts: Verdict[] = [];
  for (const name of names.sort()) {
    const raw = await readFile(`${dir}/${name}`, "utf8");
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      throw new Error(`${dir}/${name} is not valid JSON: ${(error as Error).message}`);
    }
    const candidate = data as Partial<Verdict> | null;
    if (
      candidate === null ||
      typeof candidate !== "object" ||
      typeof candidate.pr !== "number" ||
      typeof candidate.verdict !== "string" ||
      !Array.isArray(candidate.evidence)
    ) {
      throw new Error(`${dir}/${name} is not a valid verdict file (needs pr, verdict and evidence).`);
    }
    verdicts.push(candidate as Verdict);
  }
  return verdicts.sort((a, b) => a.pr - b.pr);
}

/** Write the report to disk (creates the folder). Returns the path written. */
export async function writeMorningReport(report: string, path: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, report, "utf8");
  return path;
}

// --- CLI ---------------------------------------------------------------------

type CliArgs = {
  verdicts?: string;
  out?: string;
  notes?: string;
  date?: string;
  timezone?: string;
  discord: boolean;
};

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = { discord: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`Missing value for ${String(flag)}`);
      index += 1;
      return next;
    };
    if (flag === "--verdicts") args.verdicts = value();
    else if (flag === "--out") args.out = value();
    else if (flag === "--notes") args.notes = value();
    else if (flag === "--date") args.date = value();
    else if (flag === "--timezone") args.timezone = value();
    else if (flag === "--discord") args.discord = true;
    else throw new Error(`Unknown argument: ${String(flag)}`);
  }
  return args;
}

async function readNotesFile(path: string): Promise<string[]> {
  const text = (await readFile(path, "utf8")).trim();
  if (text === "") return [];
  if (text.startsWith("[")) {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error(`${path} must be a JSON array of strings or one note per line.`);
    return parsed.map((item) => String(item)).filter((item) => item.trim() !== "");
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*]\s*/, "").trim())
    .filter((line) => line !== "");
}

async function main(argv: string[]): Promise<void> {
  readDotEnv(".env");
  const args = parseCliArgs(argv);
  const verdictsDir = args.verdicts ?? process.env.VERDICTS_DIR ?? "verdicts";
  const outPath = args.out ?? process.env.MORNING_REPORT_PATH ?? "runs/morning-report.md";
  const timezone = args.timezone ?? process.env.REPORT_TIMEZONE ?? "Asia/Kolkata";

  const verdicts = await loadVerdictsFromDir(verdictsDir);
  if (verdicts.length === 0) {
    throw new Error(`No verdicts found in ${verdictsDir}. Run the night shift first (or pass --verdicts).`);
  }
  const notes = args.notes ? await readNotesFile(args.notes) : [];

  const input: ReportInput = { verdicts, notes, timezone, reportPath: outPath };
  if (args.date) input.date = args.date;

  const written = await writeMorningReport(buildMorningReport(input), outPath);
  console.log(`Morning report written to ${written}`);

  if (args.discord) {
    const webhook = process.env.DISCORD_WEBHOOK_URL;
    if (!webhook) throw new Error("--discord was given but DISCORD_WEBHOOK_URL is not set.");
    await sendDiscordMessage(webhook, buildDiscordMessage(input));
    console.log("Discord message sent.");
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });
}
