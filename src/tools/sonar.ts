// SonarQube Cloud API client: quality gate + open issues for a pull request.
// Person 3 owns this file. It uses global fetch (Node 22 has it built in).

import type { SonarIssue } from "../types.ts";

export type SonarTarget = { pullRequest?: number; branch?: string };

export type SonarGateCondition = {
  metric: string;
  status: string;
  comparator?: string;
  threshold?: string;
  actual?: string;
};

export type SonarGateResult = {
  status: "passed" | "failed";
  raw: string;
  conditions: SonarGateCondition[];
};

/** The part of SonarClient that the verifier needs. Tests pass a fake. */
export interface SonarReader {
  getGate(target: SonarTarget): Promise<SonarGateResult | null>;
  waitForGate(target: SonarTarget): Promise<SonarGateResult | null>;
  getIssues(target: SonarTarget, options?: { max?: number }): Promise<SonarIssue[]>;
}

export type FetchResponse = {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text?(): Promise<string>;
};

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string> },
) => Promise<FetchResponse>;

export class SonarError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "SonarError";
    if (status !== undefined) this.status = status;
  }
}

export type SonarClientOptions = {
  token: string;
  projectKey: string;
  hostUrl?: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  timeoutMs?: number;
};

const DEFAULT_HOST = "https://sonarcloud.io";
const ISSUE_PAGE_SIZE = 100;
const MAX_ISSUE_PAGES = 10;

/** SonarQube gate status ("OK" / "ERROR" / "WARN" / "NONE") to our two states. */
export function normalizeGateStatus(raw: string): "passed" | "failed" | null {
  const value = raw.trim().toUpperCase();
  if (value === "OK") return "passed";
  if (value === "ERROR" || value === "WARN") return "failed";
  return null;
}

/** Convert one raw /api/issues/search item into a SonarIssue. Returns null when malformed. */
export function normalizeIssue(raw: Record<string, unknown>): SonarIssue | null {
  if (typeof raw.message !== "string" || raw.message === "") return null;
  const issue: SonarIssue = {
    key: String(raw.key ?? ""),
    rule: String(raw.rule ?? ""),
    severity: String(raw.severity ?? "UNKNOWN"),
    type: String(raw.type ?? "CODE_SMELL"),
    message: raw.message,
    component: String(raw.component ?? ""),
  };
  if (typeof raw.line === "number") issue.line = raw.line;
  return issue;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export class SonarClient implements SonarReader {
  private readonly token: string;
  private readonly projectKey: string;
  private readonly hostUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly timeoutMs: number;

  constructor(options: SonarClientOptions) {
    this.token = options.token;
    this.projectKey = options.projectKey;
    this.hostUrl = (options.hostUrl ?? DEFAULT_HOST).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchLike);
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
    this.pollMs = options.pollMs ?? 20_000;
    this.timeoutMs = options.timeoutMs ?? 15 * 60_000;
  }

  private targetParams(target: SonarTarget): URLSearchParams {
    const params = new URLSearchParams();
    params.set("projectKey", this.projectKey);
    if (target.pullRequest !== undefined) {
      params.set("pullRequest", String(target.pullRequest));
    } else if (target.branch !== undefined) {
      params.set("branch", target.branch);
    }
    return params;
  }

  private async request(path: string, params: URLSearchParams): Promise<{ status: number; body: unknown }> {
    const url = `${this.hostUrl}${path}?${params.toString()}`;
    let response: FetchResponse;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: "application/json",
        },
      });
    } catch (error) {
      throw new SonarError(`SonarQube request failed: ${(error as Error).message}`);
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, body };
  }

  private assertAuthorized(status: number): void {
    if (status === 401 || status === 403) {
      throw new SonarError(
        `SonarQube rejected the token (HTTP ${status}). Check SONAR_TOKEN and its permissions.`,
        status,
      );
    }
  }

  /**
   * Read the quality gate of a PR (or branch).
   * Returns null when SonarQube has no analysis for it yet.
   */
  async getGate(target: SonarTarget): Promise<SonarGateResult | null> {
    const { status, body } = await this.request("/api/qualitygates/project_status", this.targetParams(target));
    if (status === 404) return null;
    this.assertAuthorized(status);
    if (status < 200 || status >= 300) {
      throw new SonarError(`SonarQube quality gate request failed (HTTP ${status}).`, status);
    }

    const data = body as {
      projectStatus?: { status?: unknown; conditions?: Array<Record<string, unknown>> };
    } | null;
    const projectStatus = data?.projectStatus;
    if (!projectStatus || typeof projectStatus.status !== "string") return null;

    const mapped = normalizeGateStatus(projectStatus.status);
    if (mapped === null) return null; // "NONE": no analysis yet

    const conditions: SonarGateCondition[] = (projectStatus.conditions ?? []).map((condition) => ({
      metric: String(condition.metricKey ?? ""),
      status: String(condition.status ?? ""),
      comparator: condition.comparator === undefined ? undefined : String(condition.comparator),
      threshold: condition.errorThreshold === undefined ? undefined : String(condition.errorThreshold),
      actual: condition.actualValue === undefined ? undefined : String(condition.actualValue),
    }));
    return { status: mapped, raw: projectStatus.status, conditions };
  }

  /**
   * Poll SonarQube until the gate is available (analysis is async after a push).
   * Returns null when the timeout expires.
   */
  async waitForGate(target: SonarTarget): Promise<SonarGateResult | null> {
    const started = this.now();
    for (;;) {
      const gate = await this.getGate(target);
      if (gate) return gate;
      if (this.now() - started >= this.timeoutMs) return null;
      await this.sleep(this.pollMs);
    }
  }

  /** Read open issues of a PR (or branch), newest first, up to options.max (default 200). */
  async getIssues(target: SonarTarget, options: { max?: number } = {}): Promise<SonarIssue[]> {
    const max = Math.max(0, options.max ?? 200);
    const issues: SonarIssue[] = [];
    let page = 1;

    while (issues.length < max && page <= MAX_ISSUE_PAGES) {
      const params = this.targetParams(target);
      // /api/issues/search takes componentKeys; projectKey is only valid for the quality gate API.
      params.delete("projectKey");
      params.set("componentKeys", this.projectKey);
      params.set("resolved", "false");
      params.set("ps", String(ISSUE_PAGE_SIZE));
      params.set("p", String(page));

      const { status, body } = await this.request("/api/issues/search", params);
      this.assertAuthorized(status);
      if (status < 200 || status >= 300) {
        throw new SonarError(`SonarQube issues request failed (HTTP ${status}).`, status);
      }

      const data = body as {
        issues?: Array<Record<string, unknown>>;
        total?: number;
        paging?: { total?: number };
      } | null;
      const pageIssues = data?.issues ?? [];
      for (const raw of pageIssues) {
        const issue = normalizeIssue(raw);
        if (issue) issues.push(issue);
      }

      const total = data?.total ?? data?.paging?.total ?? pageIssues.length;
      if (pageIssues.length === 0 || page * ISSUE_PAGE_SIZE >= total) break;
      page += 1;
    }

    return issues.slice(0, max);
  }
}
