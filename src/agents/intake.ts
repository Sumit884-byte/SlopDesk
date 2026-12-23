// intake (Person 1): finds PRs the night shift has not triaged yet and turns them into PrJobs.
// index.ts calls it every 5 minutes.

import type { GitHubReader, PullSummary } from "../tools/github.ts";
import { linkedIssueNumbers } from "../tools/issueMatch.ts";
import type { Ledger } from "../ledger.ts";
import type { PrJob } from "../types.ts";

export type IntakeOptions = {
  repo?: string;
  /** Only PRs into this branch. */
  baseBranch?: string;
  /** Head branches the night shift itself pushes; never triaged. */
  ignoreHeadPrefixes?: string[];
  /** Skip draft PRs (default true). */
  skipDrafts?: boolean;
  /** Most failed attempts before a PR is given up on (default 3). */
  maxAttempts?: number;
};

export function toJob(pull: PullSummary, repo?: string): PrJob {
  const job: PrJob = {
    pr: pull.number,
    title: pull.title,
    author: pull.author,
    headRef: pull.headRef,
    headSha: pull.headSha,
    baseRef: pull.baseRef,
  };
  if (repo) job.repo = repo;
  const issue = linkedIssueNumbers(`${pull.title}\n${pull.body}`)[0];
  if (issue !== undefined) job.issue = issue;
  return job;
}

export type IntakeResult = {
  jobs: PrJob[];
  /** PR bodies by number (PrJob has no body field; the pipeline needs it). */
  bodies: Map<number, string>;
  skipped: { pr: number; reason: string }[];
};

/** New work, oldest PR first, so the first PR of a duplicate pair is always triaged first. */
export async function intake(github: Pick<GitHubReader, "listOpenPulls">, ledger: Ledger, options: IntakeOptions = {}): Promise<IntakeResult> {
  const ignore = options.ignoreHeadPrefixes ?? ["salvage/"];
  const skipDrafts = options.skipDrafts ?? true;
  const maxAttempts = options.maxAttempts ?? 3;

  const pulls = await github.listOpenPulls();
  const jobs: PrJob[] = [];
  const bodies = new Map<number, string>();
  const skipped: { pr: number; reason: string }[] = [];

  for (const pull of [...pulls].sort((a, b) => a.number - b.number)) {
    const entry = ledger.get(pull.number);
    if (entry?.status === "done") continue;
    if (options.baseBranch && pull.baseRef !== options.baseBranch) {
      skipped.push({ pr: pull.number, reason: `targets ${pull.baseRef}, not ${options.baseBranch}` });
      continue;
    }
    if (ignore.some((prefix) => pull.headRef.startsWith(prefix))) {
      skipped.push({ pr: pull.number, reason: `head ${pull.headRef} is ours` });
      continue;
    }
    if (skipDrafts && pull.draft) {
      skipped.push({ pr: pull.number, reason: "draft" });
      continue;
    }
    if (entry?.status === "failed" && entry.attempts >= maxAttempts) {
      skipped.push({ pr: pull.number, reason: `gave up after ${entry.attempts} attempts` });
      continue;
    }
    jobs.push(toJob(pull, options.repo));
    bodies.set(pull.number, pull.body);
  }
  return { jobs, bodies, skipped };
}
