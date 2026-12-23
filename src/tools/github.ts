// github (Person 1): the few GitHub REST calls the night shift needs. No dependencies:
// `fetch` is injectable for tests.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LinkedIssue } from "./issueMatch.ts";

export type GitHubResponse = {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
};

export type GitHubFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<GitHubResponse>;

export type PullSummary = {
  number: number;
  title: string;
  body: string;
  author: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  draft: boolean;
  createdAt: string;
};

/** What the rest of the pipeline reads from GitHub. */
export interface GitHubReader {
  listOpenPulls(): Promise<PullSummary[]>;
  getPull(number: number): Promise<PullSummary>;
  getDiff(number: number): Promise<string>;
  getIssue(number: number): Promise<LinkedIssue | null>;
}

export class GitHubError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

export type GitHubClientOptions = {
  token: string;
  /** owner/name */
  repo: string;
  apiUrl?: string;
  fetchImpl?: GitHubFetch;
  /** Only PRs into this branch (default: all). */
  baseBranch?: string;
};

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function toPullSummary(raw: Record<string, unknown>): PullSummary {
  const head = (raw.head ?? {}) as Record<string, unknown>;
  const base = (raw.base ?? {}) as Record<string, unknown>;
  const user = (raw.user ?? {}) as Record<string, unknown>;
  return {
    number: Number(raw.number),
    title: asString(raw.title),
    body: asString(raw.body),
    author: asString(user.login),
    headRef: asString(head.ref),
    headSha: asString(head.sha),
    baseRef: asString(base.ref),
    draft: raw.draft === true,
    createdAt: asString(raw.created_at),
  };
}

export class GitHubClient implements GitHubReader {
  private readonly token: string;
  private readonly repo: string;
  private readonly apiUrl: string;
  private readonly fetchImpl: GitHubFetch;
  private readonly baseBranch: string | undefined;

  constructor(options: GitHubClientOptions) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(options.repo)) {
      throw new Error(`GitHub repo must look like owner/name, got "${options.repo}".`);
    }
    this.token = options.token;
    this.repo = options.repo;
    this.apiUrl = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? (fetch as unknown as GitHubFetch);
    this.baseBranch = options.baseBranch;
  }

  private async request(path: string, accept = "application/vnd.github+json"): Promise<GitHubResponse> {
    const headers: Record<string, string> = {
      accept,
      "user-agent": "slop-desk-night-shift",
      "x-github-api-version": "2022-11-28",
    };
    if (this.token !== "") headers.authorization = `Bearer ${this.token}`;
    const response = await this.fetchImpl(`${this.apiUrl}/repos/${this.repo}${path}`, { method: "GET", headers });
    if (!response.ok) {
      let detail = "";
      try {
        const data = (await response.json()) as { message?: unknown };
        detail = typeof data?.message === "string" ? data.message : "";
      } catch {
        detail = "";
      }
      throw new GitHubError(`GitHub GET ${path} failed: ${detail || `HTTP ${response.status}`}`, response.status);
    }
    return response;
  }

  /** Open PRs, oldest first. Follows pagination. */
  async listOpenPulls(): Promise<PullSummary[]> {
    const out: PullSummary[] = [];
    const base = this.baseBranch ? `&base=${encodeURIComponent(this.baseBranch)}` : "";
    for (let page = 1; page <= 20; page += 1) {
      const response = await this.request(`/pulls?state=open&sort=created&direction=asc&per_page=100&page=${page}${base}`);
      const items = (await response.json()) as Record<string, unknown>[];
      if (!Array.isArray(items)) throw new GitHubError("GitHub returned a non-list for /pulls", response.status);
      out.push(...items.map(toPullSummary));
      if (items.length < 100) break;
    }
    return out.sort((a, b) => a.number - b.number);
  }

  async getPull(number: number): Promise<PullSummary> {
    const response = await this.request(`/pulls/${number}`);
    return toPullSummary((await response.json()) as Record<string, unknown>);
  }

  /** Unified diff of the PR against its base (what `git diff base...head` prints). */
  async getDiff(number: number): Promise<string> {
    const response = await this.request(`/pulls/${number}`, "application/vnd.github.diff");
    return response.text();
  }

  /** The issue, or null when it does not exist on the repo. */
  async getIssue(number: number): Promise<LinkedIssue | null> {
    try {
      const response = await this.request(`/issues/${number}`);
      const raw = (await response.json()) as Record<string, unknown>;
      // Issues and PRs share numbers; "Fixes #3" pointing at PR #3 is not an issue.
      if (raw.pull_request !== undefined && raw.pull_request !== null) return null;
      return { number: Number(raw.number), title: asString(raw.title), body: asString(raw.body) };
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || error.status === 410)) return null;
      throw error;
    }
  }
}

/**
 * Issues described in fixtures/prs/<pr>/meta.json, by number. The replay opens PRs that say
 * "Fixes #101" without creating issue #101 on the fork (GitHub cannot create an issue with a
 * chosen number), so the night shift reads the issue text from the fixtures instead.
 */
export function loadFixtureIssues(dir = "fixtures/prs"): Map<number, LinkedIssue> {
  const issues = new Map<number, LinkedIssue>();
  if (!existsSync(dir)) return issues;
  for (const name of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
    const metaPath = join(dir, name, "meta.json");
    if (!existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { issue?: Partial<LinkedIssue> };
      const issue = meta.issue;
      if (issue && typeof issue.number === "number") {
        issues.set(issue.number, { number: issue.number, title: issue.title ?? "", body: issue.body ?? "" });
      }
    } catch {
      // A broken fixture file must not stop the night shift.
    }
  }
  return issues;
}

/** GitHub first; the fixture issues when GitHub does not have it. */
export async function resolveIssue(
  github: Pick<GitHubReader, "getIssue">,
  number: number,
  fallback: Map<number, LinkedIssue> = new Map(),
): Promise<LinkedIssue | null> {
  const live = await github.getIssue(number);
  if (live && (live.title !== "" || live.body !== "")) return live;
  return fallback.get(number) ?? live;
}
