// replay-prs.ts (Person 3): opens the fixture PRs on the fork, one every
// N minutes, so the agents have real PRs to triage overnight.
//
// Usage:
//   node scripts/replay-prs.ts [--every 10] [--count 40] [--start 1]
//                              [--once] [--dry-run] [--base main]
//                              [--repo owner/name] [--fixtures fixtures/prs]
//                              [--log runs/replay.log]
//
// Needs GITHUB_TOKEN (and GITHUB_REPO, or --repo). The fork must already
// contain the files of fixtures/base-repo on its base branch (see README).

import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readDotEnv } from "../src/config.ts";

export type FixtureIssue = { number: number; title: string; body: string };

export type FixtureMeta = {
  pr: number;
  category: string;
  title: string;
  body: string;
  branch: string;
  issue?: FixtureIssue;
  delete?: string[];
};

export type FixtureFile = { path: string; content: string };
export type Fixture = { meta: FixtureMeta; files: FixtureFile[] };

export type GitHubResponse = {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text?(): Promise<string>;
};

export type GitHubFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<GitHubResponse>;

export type OpenFixtureOptions = {
  repo: string;
  token: string;
  base?: string;
  apiUrl?: string;
  fetchImpl?: GitHubFetch;
};

export type OpenFixtureResult = {
  status: "opened" | "exists";
  branch: string;
  number?: number;
  url?: string;
};

function fixtureName(pr: number): string {
  return `pr-${String(pr).padStart(2, "0")}`;
}

async function collectFiles(root: string, rel: string, out: FixtureFile[]): Promise<void> {
  const dir = rel === "" ? root : join(root, rel);
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      await collectFiles(root, childRel, out);
    } else {
      const content = await readFile(join(root, childRel), "utf8");
      out.push({ path: childRel, content });
    }
  }
}

/** Read fixtures/prs/pr-XX/{meta.json,files/**}, sorted by PR number. */
export async function loadFixtures(dir = "fixtures/prs"): Promise<Fixture[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const fixtures: Fixture[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^pr-\d{2}$/.test(entry.name)) continue;
    const prDir = join(dir, entry.name);
    const metaRaw = await readFile(join(prDir, "meta.json"), "utf8");
    const meta = JSON.parse(metaRaw) as FixtureMeta;
    if (
      !Number.isInteger(meta.pr) ||
      typeof meta.title !== "string" ||
      typeof meta.body !== "string" ||
      typeof meta.branch !== "string"
    ) {
      throw new Error(`Invalid meta.json in ${prDir}`);
    }
    const files: FixtureFile[] = [];
    const filesDir = join(prDir, "files");
    if (existsSync(filesDir)) await collectFiles(filesDir, "", files);
    fixtures.push({ meta, files });
  }
  fixtures.sort((a, b) => a.meta.pr - b.meta.pr);
  return fixtures;
}

function messageOf(data: unknown): string {
  const message = (data as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : "";
}

/** Create a branch from the fixture files and open (or update) its pull request. */
export async function openFixturePr(fixture: Fixture, options: OpenFixtureOptions): Promise<OpenFixtureResult> {
  const fetchImpl = options.fetchImpl ?? (fetch as unknown as GitHubFetch);
  const apiUrl = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const base = options.base ?? "main";
  const { meta, files } = fixture;
  const repoPath = `/repos/${options.repo}`;

  const headers: Record<string, string> = {
    authorization: `Bearer ${options.token}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
    "user-agent": "slop-desk-replay",
  };

  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> => {
    const init: { method?: string; headers?: Record<string, string>; body?: string } = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await fetchImpl(`${apiUrl}${path}`, init);
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    return { status: response.status, data };
  };

  const expectOk = (response: { status: number; data: unknown }, what: string): unknown => {
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`${what} failed: ${messageOf(response.data) || `HTTP ${response.status}`}`);
    }
    return response.data;
  };

  // 1. Base commit and its tree.
  const ref = expectOk(await call("GET", `${repoPath}/git/ref/heads/${base}`), `Read base branch "${base}"`) as {
    object?: { sha?: string };
  };
  const baseSha = ref.object?.sha;
  if (!baseSha) throw new Error(`Base branch "${base}" not found in ${options.repo}.`);
  const baseCommit = expectOk(await call("GET", `${repoPath}/git/commits/${baseSha}`), "Read base commit") as {
    tree?: { sha?: string };
  };
  const baseTree = baseCommit.tree?.sha;
  if (!baseTree) throw new Error(`Could not read the tree of ${baseSha}.`);

  // 2. One blob per changed file; deleted files use sha: null.
  const tree: Array<{ path: string; mode: string; type: string; sha: string | null }> = [];
  for (const file of files) {
    const blob = expectOk(
      await call("POST", `${repoPath}/git/blobs`, { content: file.content, encoding: "utf-8" }),
      `Create blob ${file.path}`,
    ) as { sha?: string };
    if (!blob.sha) throw new Error(`No blob sha for ${file.path}.`);
    tree.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha });
  }
  for (const path of meta.delete ?? []) {
    tree.push({ path, mode: "100644", type: "blob", sha: null });
  }

  // 3. New tree on top of the base tree, then a commit.
  const newTree = expectOk(
    await call("POST", `${repoPath}/git/trees`, { base_tree: baseTree, tree }),
    "Create tree",
  ) as { sha?: string };
  if (!newTree.sha) throw new Error("No tree sha in response.");
  const newCommit = expectOk(
    await call("POST", `${repoPath}/git/commits`, {
      message: `${meta.title} (fixture ${fixtureName(meta.pr)})`,
      tree: newTree.sha,
      parents: [baseSha],
    }),
    "Create commit",
  ) as { sha?: string };
  if (!newCommit.sha) throw new Error("No commit sha in response.");

  // 4. Branch: create it, or force-update it when it already exists.
  const branchRef = `${repoPath}/git/refs/heads/${meta.branch}`;
  const createdRef = await call("POST", `${repoPath}/git/refs`, {
    ref: `refs/heads/${meta.branch}`,
    sha: newCommit.sha,
  });
  if (createdRef.status === 422) {
    expectOk(await call("PATCH", branchRef, { sha: newCommit.sha, force: true }), `Update branch ${meta.branch}`);
  } else {
    expectOk(createdRef, `Create branch ${meta.branch}`);
  }

  // 5. Pull request.
  const prResponse = await call("POST", `${repoPath}/pulls`, {
    title: meta.title,
    head: meta.branch,
    base,
    body: meta.body,
  });
  if (prResponse.status === 422) {
    if (/already exists/i.test(messageOf(prResponse.data))) {
      return { status: "exists", branch: meta.branch };
    }
    throw new Error(`Open PR for ${meta.branch} failed: ${messageOf(prResponse.data) || "HTTP 422"}`);
  }
  const pr = expectOk(prResponse, `Open PR for ${meta.branch}`) as { number?: number; html_url?: string };
  const result: OpenFixtureResult = { status: "opened", branch: meta.branch };
  if (typeof pr.number === "number") result.number = pr.number;
  if (typeof pr.html_url === "string") result.url = pr.html_url;
  return result;
}

export type ReplayOptions = {
  repo: string;
  token: string;
  fixturesDir?: string;
  base?: string;
  apiUrl?: string;
  fetchImpl?: GitHubFetch;
  everyMinutes?: number;
  count?: number;
  start?: number;
  once?: boolean;
  dryRun?: boolean;
  logPath?: string;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
};

export type ReplaySummary = {
  planned: number[];
  opened: number[];
  skipped: number[];
  failed: Array<{ pr: number; error: string }>;
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });

export async function runReplay(options: ReplayOptions): Promise<ReplaySummary> {
  const everyMinutes = options.everyMinutes ?? 10;
  const count = options.count ?? 40;
  const start = options.start ?? 1;
  const sleep = options.sleep ?? defaultSleep;
  const say = options.log ?? ((line: string) => console.log(line));

  const logLine = async (text: string): Promise<void> => {
    const line = `${new Date().toISOString()} [replay] ${text}`;
    say(line);
    if (options.logPath) {
      await mkdir(dirname(options.logPath), { recursive: true });
      await appendFile(options.logPath, `${line}\n`, "utf8");
    }
  };

  const all = await loadFixtures(options.fixturesDir ?? "fixtures/prs");
  const chosen = all.filter((fixture) => fixture.meta.pr >= start).slice(0, count);
  const summary: ReplaySummary = { planned: chosen.map((fixture) => fixture.meta.pr), opened: [], skipped: [], failed: [] };

  if (options.dryRun) {
    for (let index = 0; index < chosen.length; index += 1) {
      const fixture = chosen[index];
      if (fixture === undefined) continue;
      const minutes = options.once ? 0 : index * everyMinutes;
      await logLine(
        `dry-run: T+${minutes} min: would open fixture ${fixtureName(fixture.meta.pr)} "${fixture.meta.title}" (${fixture.meta.category})`,
      );
    }
    return summary;
  }

  if (options.token.trim() === "") throw new Error("GITHUB_TOKEN is missing.");
  if (options.repo.trim() === "" || !options.repo.includes("/")) throw new Error("GITHUB_REPO must look like owner/name.");

  for (let index = 0; index < chosen.length; index += 1) {
    const fixture = chosen[index];
    if (fixture === undefined) continue;
    if (index > 0 && !options.once) await sleep(everyMinutes * 60_000);
    const name = fixtureName(fixture.meta.pr);
    try {
      const result = await openFixturePr(fixture, {
        repo: options.repo,
        token: options.token,
        base: options.base,
        apiUrl: options.apiUrl,
        fetchImpl: options.fetchImpl,
      });
      if (result.status === "opened") {
        summary.opened.push(fixture.meta.pr);
        await logLine(
          `opened fixture ${name} as PR #${String(result.number ?? "?")}${result.url ? ` ${result.url}` : ""} (${fixture.meta.category})`,
        );
      } else {
        summary.skipped.push(fixture.meta.pr);
        await logLine(`fixture ${name}: PR already open, skipped (${fixture.meta.category})`);
      }
    } catch (error) {
      summary.failed.push({ pr: fixture.meta.pr, error: (error as Error).message });
      await logLine(`fixture ${name} FAILED: ${(error as Error).message}`);
    }
    if (options.once) break;
  }

  await logLine(
    `done: opened=${summary.opened.length} skipped=${summary.skipped.length} failed=${summary.failed.length}`,
  );
  return summary;
}

// --- CLI ---------------------------------------------------------------------

type CliArgs = {
  every?: number;
  count?: number;
  start?: number;
  once: boolean;
  dryRun: boolean;
  base?: string;
  repo?: string;
  fixtures?: string;
  log?: string;
  apiUrl?: string;
};

function parseNumber(flag: string, raw: string, min: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min) {
    throw new Error(`${flag} must be a whole number >= ${min}, got "${raw}".`);
  }
  return value;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = { once: false, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`Missing value for ${String(flag)}`);
      index += 1;
      return next;
    };
    if (flag === "--every") args.every = parseNumber(flag, value(), 0);
    else if (flag === "--count") args.count = parseNumber(flag, value(), 1);
    else if (flag === "--start") args.start = parseNumber(flag, value(), 1);
    else if (flag === "--once") args.once = true;
    else if (flag === "--dry-run") args.dryRun = true;
    else if (flag === "--base") args.base = value();
    else if (flag === "--repo") args.repo = value();
    else if (flag === "--fixtures") args.fixtures = value();
    else if (flag === "--log") args.log = value();
    else if (flag === "--api-url") args.apiUrl = value();
    else throw new Error(`Unknown argument: ${String(flag)}`);
  }
  return args;
}

function envNumber(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  return parseNumber(key, raw.trim(), 0);
}

async function main(argv: string[]): Promise<void> {
  readDotEnv(".env");
  const args = parseCliArgs(argv);
  const options: ReplayOptions = {
    repo: args.repo ?? process.env.GITHUB_REPO ?? "",
    token: process.env.GITHUB_TOKEN ?? "",
    everyMinutes: args.every ?? envNumber("REPLAY_EVERY_MINUTES", 10),
    count: args.count ?? envNumber("REPLAY_COUNT", 40),
    start: args.start ?? 1,
    once: args.once,
    dryRun: args.dryRun,
    logPath: args.log ?? process.env.REPLAY_LOG_PATH ?? "runs/replay.log",
  };
  if (args.base !== undefined) options.base = args.base;
  else if (process.env.GITHUB_BASE_BRANCH) options.base = process.env.GITHUB_BASE_BRANCH;
  if (args.fixtures !== undefined) options.fixturesDir = args.fixtures;
  if (args.apiUrl !== undefined) options.apiUrl = args.apiUrl;

  const summary = await runReplay(options);
  if (summary.failed.length > 0) process.exitCode = 1;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });
}
