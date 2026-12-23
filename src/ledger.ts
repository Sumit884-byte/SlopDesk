// ledger (Person 1): what the night shift has done, so a restart never repeats or loses work.
//
// One JSON file (state/ledger.json by default) with an entry per PR: its status, the last
// pipeline step that finished, the verdict at that point and the PR's dedup fingerprint.
// Every change is written to a temporary file and renamed over the old one, so a power cut
// (or `kill -9`, see scripts/pull-the-plug.sh) leaves either the old or the new ledger, never
// half of one.
//
// Omega keeps the workflow's own checkpoints (state/omega/runs.json). The ledger is the
// cheaper, human-readable view on top: which PRs are done, which one was interrupted, and at
// which step.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, openSync, fsyncSync, closeSync } from "node:fs";
import { dirname } from "node:path";
import type { DedupFingerprint } from "./agents/dedup.ts";
import type { PrJob, Verdict } from "./types.ts";

export type LedgerStatus = "running" | "done" | "failed";

export type LedgerEntry = {
  pr: number;
  status: LedgerStatus;
  job: PrJob;
  /** Last pipeline step that finished. */
  step?: string;
  /** Steps finished, in order (a resumed run does not repeat them). */
  steps: string[];
  verdict?: Verdict;
  fingerprint?: DedupFingerprint;
  /** How many times the PR was started (1 = first try; more = resumed or retried). */
  attempts: number;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  error?: string;
};

export type LedgerData = {
  version: 1;
  entries: Record<string, LedgerEntry>;
};

function emptyData(): LedgerData {
  return { version: 1, entries: {} };
}

function parseLedger(text: string, path: string): LedgerData {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
  }
  const candidate = data as Partial<LedgerData> | null;
  if (!candidate || typeof candidate !== "object" || candidate.version !== 1 || typeof candidate.entries !== "object" || candidate.entries === null) {
    throw new Error(`${path} is not a Slop Desk ledger (expected {"version": 1, "entries": {...}}).`);
  }
  return candidate as LedgerData;
}

export class Ledger {
  readonly path: string;
  private data: LedgerData;
  private readonly now: () => Date;

  private constructor(path: string, data: LedgerData, now: () => Date) {
    this.path = path;
    this.data = data;
    this.now = now;
  }

  /** Open the ledger file, or start an empty one when it does not exist yet. */
  static open(path: string, now: () => Date = () => new Date()): Ledger {
    const data = existsSync(path) ? parseLedger(readFileSync(path, "utf8"), path) : emptyData();
    return new Ledger(path, data, now);
  }

  /** A ledger that is never written to disk (tests, dry runs). */
  static inMemory(now: () => Date = () => new Date()): Ledger {
    return new Ledger("", emptyData(), now);
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  private save(): void {
    if (this.path === "") return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, "utf8");
    const fd = openSync(tmp, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.path);
  }

  get(pr: number): LedgerEntry | undefined {
    return this.data.entries[String(pr)];
  }

  entries(): LedgerEntry[] {
    return Object.values(this.data.entries).sort((a, b) => a.pr - b.pr);
  }

  isDone(pr: number): boolean {
    return this.get(pr)?.status === "done";
  }

  /** PRs that were started but not finished: a crash happened while they ran. */
  interrupted(): LedgerEntry[] {
    return this.entries().filter((entry) => entry.status === "running");
  }

  failed(): LedgerEntry[] {
    return this.entries().filter((entry) => entry.status === "failed");
  }

  /** Start (or resume) a PR. Keeps the steps already finished. */
  start(job: PrJob): LedgerEntry {
    const existing = this.get(job.pr);
    const now = this.stamp();
    const entry: LedgerEntry = existing
      ? { ...existing, job: { ...existing.job, ...job }, status: "running", attempts: existing.attempts + 1, updatedAt: now }
      : { pr: job.pr, status: "running", job, steps: [], attempts: 1, startedAt: now, updatedAt: now };
    delete entry.error;
    this.data.entries[String(job.pr)] = entry;
    this.save();
    return entry;
  }

  /** Record that a step finished, with the verdict after it. */
  checkpoint(pr: number, step: string, verdict: Verdict): void {
    const entry = this.require(pr);
    entry.step = step;
    if (!entry.steps.includes(step)) entry.steps.push(step);
    entry.verdict = verdict;
    entry.updatedAt = this.stamp();
    this.save();
  }

  setFingerprint(pr: number, fingerprint: DedupFingerprint): void {
    const entry = this.require(pr);
    entry.fingerprint = fingerprint;
    entry.updatedAt = this.stamp();
    this.save();
  }

  /** Fingerprints of every other PR seen so far (for dedup). */
  fingerprints(exceptPr?: number): DedupFingerprint[] {
    return this.entries()
      .filter((entry) => entry.pr !== exceptPr && entry.fingerprint !== undefined)
      .map((entry) => entry.fingerprint as DedupFingerprint);
  }

  /** The original PR when `pr` was marked a duplicate, else undefined. */
  duplicateOf(pr: number): number | undefined {
    const verdict = this.get(pr)?.verdict;
    return verdict?.verdict === "duplicate" ? verdict.duplicateOf : undefined;
  }

  finish(pr: number, verdict: Verdict): void {
    const entry = this.require(pr);
    const now = this.stamp();
    entry.status = "done";
    entry.verdict = verdict;
    entry.updatedAt = now;
    entry.finishedAt = now;
    delete entry.error;
    this.save();
  }

  fail(pr: number, error: string): void {
    const entry = this.require(pr);
    entry.status = "failed";
    entry.error = error;
    entry.updatedAt = this.stamp();
    this.save();
  }

  /** Counts for the night log. */
  summary(): { done: number; running: number; failed: number } {
    const counts = { done: 0, running: 0, failed: 0 };
    for (const entry of this.entries()) counts[entry.status] += 1;
    return counts;
  }

  private require(pr: number): LedgerEntry {
    const entry = this.get(pr);
    if (!entry) throw new Error(`PR #${pr} is not in the ledger; call start() first.`);
    return entry;
  }
}
