import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubClient, GitHubError, loadFixtureIssues, resolveIssue, toPullSummary, type GitHubFetch } from "../src/tools/github.ts";

type Call = { url: string; headers: Record<string, string> };

function fakeFetch(routes: Record<string, { status?: number; json?: unknown; text?: string }>, calls: Call[] = []): GitHubFetch {
  return async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    const path = url.replace("https://api.github.com/repos/me/calc", "");
    const route = routes[path] ?? { status: 404, json: { message: "Not Found" } };
    const status = route.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => {
        if (route.json === undefined) throw new Error("no json");
        return route.json;
      },
      text: async () => route.text ?? "",
    };
  };
}

const rawPull = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  title: `PR ${number}`,
  body: `body ${number}`,
  user: { login: "bot" },
  head: { ref: `fixture/pr-${number}`, sha: "abc" },
  base: { ref: "main" },
  draft: false,
  created_at: "2026-12-22T00:00:00Z",
  ...extra,
});

test("toPullSummary copes with missing fields", () => {
  assert.deepEqual(toPullSummary({ number: 3 }), {
    number: 3,
    title: "",
    body: "",
    author: "",
    headRef: "",
    headSha: "",
    baseRef: "",
    draft: false,
    createdAt: "",
  });
});

test("listOpenPulls sends auth, filters by base and sorts oldest first", async () => {
  const calls: Call[] = [];
  const github = new GitHubClient({
    token: "t0k",
    repo: "me/calc",
    baseBranch: "main",
    fetchImpl: fakeFetch({ "/pulls?state=open&sort=created&direction=asc&per_page=100&page=1&base=main": { json: [rawPull(5), rawPull(2)] } }, calls),
  });
  const pulls = await github.listOpenPulls();
  assert.deepEqual(pulls.map((pull) => pull.number), [2, 5]);
  assert.equal(pulls[0]?.headRef, "fixture/pr-2");
  assert.equal(calls[0]?.headers.authorization, "Bearer t0k");
});

test("listOpenPulls follows pages", async () => {
  const page1 = Array.from({ length: 100 }, (_, index) => rawPull(index + 1));
  const github = new GitHubClient({
    token: "",
    repo: "me/calc",
    fetchImpl: fakeFetch({
      "/pulls?state=open&sort=created&direction=asc&per_page=100&page=1": { json: page1 },
      "/pulls?state=open&sort=created&direction=asc&per_page=100&page=2": { json: [rawPull(101)] },
    }),
  });
  assert.equal((await github.listOpenPulls()).length, 101);
});

test("getPull, getDiff and errors", async () => {
  const calls: Call[] = [];
  const github = new GitHubClient({
    token: "",
    repo: "me/calc",
    fetchImpl: fakeFetch(
      {
        "/pulls/4": { json: rawPull(4), text: "diff --git a/x b/x\n" },
        "/pulls/9": { status: 500, json: { message: "boom" } },
        "/pulls/10": { status: 502 },
      },
      calls,
    ),
  });
  assert.equal((await github.getPull(4)).title, "PR 4");
  assert.equal(await github.getDiff(4), "diff --git a/x b/x\n");
  assert.equal(calls[1]?.headers.accept, "application/vnd.github.diff");
  assert.equal(calls[1]?.headers.authorization, undefined, "no auth header without a token");
  await assert.rejects(github.getPull(9), (error: unknown) => error instanceof GitHubError && error.status === 500 && /boom/.test(error.message));
  await assert.rejects(github.getPull(10), /HTTP 502/);
});

test("non-list from /pulls and a bad repo name are errors", async () => {
  const github = new GitHubClient({
    token: "",
    repo: "me/calc",
    fetchImpl: fakeFetch({ "/pulls?state=open&sort=created&direction=asc&per_page=100&page=1": { json: { message: "?" } } }),
  });
  await assert.rejects(github.listOpenPulls(), /non-list/);
  assert.throws(() => new GitHubClient({ token: "", repo: "nope" }), /owner\/name/);
});

test("getIssue: issue, missing issue, and a PR number are told apart", async () => {
  const github = new GitHubClient({
    token: "",
    repo: "me/calc",
    fetchImpl: fakeFetch({
      "/issues/101": { json: { number: 101, title: "add() should accept more", body: "in src/calc.js" } },
      "/issues/3": { json: { number: 3, title: "PR", body: "", pull_request: { url: "x" } } },
      "/issues/7": { status: 403, json: { message: "rate limited" } },
    }),
  });
  assert.deepEqual(await github.getIssue(101), { number: 101, title: "add() should accept more", body: "in src/calc.js" });
  assert.equal(await github.getIssue(3), null);
  assert.equal(await github.getIssue(55), null);
  await assert.rejects(github.getIssue(7), /rate limited/);
});

test("fixture issues load from meta.json and back up GitHub", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slop-desk-issues-"));
  try {
    mkdirSync(join(dir, "pr-17"));
    writeFileSync(join(dir, "pr-17", "meta.json"), JSON.stringify({ pr: 17, issue: { number: 101, title: "T", body: "B" } }));
    mkdirSync(join(dir, "pr-18"));
    writeFileSync(join(dir, "pr-18", "meta.json"), "{broken");
    mkdirSync(join(dir, "pr-19"));
    writeFileSync(join(dir, "pr-19", "meta.json"), JSON.stringify({ pr: 19 }));
    mkdirSync(join(dir, "empty"));
    const issues = loadFixtureIssues(dir);
    assert.deepEqual([...issues.keys()], [101]);
    assert.deepEqual(loadFixtureIssues(join(dir, "missing")).size, 0);

    const none = { getIssue: async () => null };
    const live = { getIssue: async (n: number) => ({ number: n, title: "live", body: "" }) };
    const blank = { getIssue: async (n: number) => ({ number: n, title: "", body: "" }) };
    assert.equal((await resolveIssue(none, 101, issues))?.title, "T");
    assert.equal((await resolveIssue(live, 101, issues))?.title, "live");
    assert.equal((await resolveIssue(blank, 101, issues))?.title, "T");
    assert.equal(await resolveIssue(none, 5, issues), null);
    assert.equal(await resolveIssue(none, 5), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the real fixture folder has the 16 linked issues", () => {
  const issues = loadFixtureIssues("fixtures/prs");
  assert.equal(issues.size, 16);
  assert.match(issues.get(101)?.body ?? "", /add\(\)/);
});
