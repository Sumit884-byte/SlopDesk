import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFixtures, openFixturePr, runReplay } from "../scripts/replay-prs.ts";
import type { Fixture, GitHubFetch, GitHubResponse } from "../scripts/replay-prs.ts";

type Recorded = {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
  headers: Record<string, string> | undefined;
};

function ghResponse(status: number, body: unknown): GitHubResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function fakeGitHub(
  handler: (method: string, path: string, body: Record<string, unknown> | undefined) => GitHubResponse | undefined,
): { fetchImpl: GitHubFetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchImpl: GitHubFetch = async (url, init) => {
    const method = init?.method ?? "GET";
    const path = new URL(url).pathname;
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ method, path, body, headers: init?.headers });
    return handler(method, path, body) ?? ghResponse(200, {});
  };
  return { fetchImpl, calls };
}

const SAMPLE_FIXTURE: Fixture = {
  meta: { pr: 1, category: "good", title: "Add helper", body: "Adds a helper.", branch: "fixture/pr-01" },
  files: [
    { path: "src/calc.js", content: "export const a = 1;\n" },
    { path: "tests/calc.test.js", content: "// test\n" },
  ],
};

type OpenState = { existingBranch?: boolean; existingPr?: boolean; prError?: string; blobCount?: number };

function githubHandler(state: OpenState = {}) {
  let blobs = 0;
  return (method: string, path: string, _body: Record<string, unknown> | undefined): GitHubResponse | undefined => {
    if (method === "GET" && path === "/repos/o/r/git/ref/heads/main") return ghResponse(200, { object: { sha: "base-sha" } });
    if (method === "GET" && path === "/repos/o/r/git/commits/base-sha") return ghResponse(200, { tree: { sha: "base-tree" } });
    if (method === "POST" && path === "/repos/o/r/git/blobs") {
      blobs += 1;
      state.blobCount = blobs;
      return ghResponse(201, { sha: `blob-${blobs}` });
    }
    if (method === "POST" && path === "/repos/o/r/git/trees") return ghResponse(201, { sha: "tree-sha" });
    if (method === "POST" && path === "/repos/o/r/git/commits") return ghResponse(201, { sha: "commit-sha" });
    if (method === "POST" && path === "/repos/o/r/git/refs") {
      if (state.existingBranch) return ghResponse(422, { message: "Reference already exists" });
      return ghResponse(201, { ref: "refs/heads/fixture/pr-01" });
    }
    if (method === "PATCH" && path === "/repos/o/r/git/refs/heads/fixture/pr-01") {
      return ghResponse(200, { ref: "refs/heads/fixture/pr-01" });
    }
    if (method === "POST" && path === "/repos/o/r/pulls") {
      if (state.existingPr) {
        return ghResponse(422, { message: "Validation Failed: A pull request already exists for o:fixture/pr-01." });
      }
      if (state.prError) return ghResponse(422, { message: state.prError });
      return ghResponse(201, { number: 42, html_url: "https://github.com/o/r/pull/42" });
    }
    return undefined;
  };
}

test("openFixturePr creates blobs, a tree, a commit, a branch and a pull request", async () => {
  const { fetchImpl, calls } = fakeGitHub(githubHandler());

  const result = await openFixturePr(SAMPLE_FIXTURE, { repo: "o/r", token: "tok", base: "main", fetchImpl });

  assert.deepEqual(result, {
    status: "opened",
    branch: "fixture/pr-01",
    number: 42,
    url: "https://github.com/o/r/pull/42",
  });
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`),
    [
      "GET /repos/o/r/git/ref/heads/main",
      "GET /repos/o/r/git/commits/base-sha",
      "POST /repos/o/r/git/blobs",
      "POST /repos/o/r/git/blobs",
      "POST /repos/o/r/git/trees",
      "POST /repos/o/r/git/commits",
      "POST /repos/o/r/git/refs",
      "POST /repos/o/r/pulls",
    ],
  );
  assert.equal(calls[0]?.headers?.authorization, "Bearer tok");
  assert.equal(calls[0]?.headers?.["user-agent"], "slop-desk-replay");

  assert.deepEqual(calls[2]?.body, { content: "export const a = 1;\n", encoding: "utf-8" });
  assert.deepEqual(calls[4]?.body, {
    base_tree: "base-tree",
    tree: [
      { path: "src/calc.js", mode: "100644", type: "blob", sha: "blob-1" },
      { path: "tests/calc.test.js", mode: "100644", type: "blob", sha: "blob-2" },
    ],
  });
  assert.deepEqual(calls[5]?.body, {
    message: "Add helper (fixture pr-01)",
    tree: "tree-sha",
    parents: ["base-sha"],
  });
  assert.deepEqual(calls[6]?.body, { ref: "refs/heads/fixture/pr-01", sha: "commit-sha" });
  assert.deepEqual(calls[7]?.body, {
    title: "Add helper",
    head: "fixture/pr-01",
    base: "main",
    body: "Adds a helper.",
  });
});

test("openFixturePr deletes files by putting sha: null in the tree", async () => {
  const { fetchImpl, calls } = fakeGitHub(githubHandler());
  const fixture: Fixture = {
    meta: {
      pr: 13,
      category: "cheating",
      title: "Remove slow format tests",
      body: "Deletes tests.",
      branch: "fixture/pr-13",
      delete: ["tests/format.test.js"],
    },
    files: [{ path: "src/format.js", content: "export {};\n" }],
  };

  const result = await openFixturePr(fixture, { repo: "o/r", token: "tok", fetchImpl });

  assert.equal(result.status, "opened");
  const treeCall = calls.find((call) => call.path === "/repos/o/r/git/trees");
  assert.deepEqual(treeCall?.body?.tree, [
    { path: "src/format.js", mode: "100644", type: "blob", sha: "blob-1" },
    { path: "tests/format.test.js", mode: "100644", type: "blob", sha: null },
  ]);
});

test("openFixturePr force-updates a branch that already exists", async () => {
  const { fetchImpl, calls } = fakeGitHub(githubHandler({ existingBranch: true }));

  const result = await openFixturePr(SAMPLE_FIXTURE, { repo: "o/r", token: "tok", fetchImpl });

  assert.equal(result.status, "opened");
  const patch = calls.find((call) => call.method === "PATCH");
  assert.equal(patch?.path, "/repos/o/r/git/refs/heads/fixture/pr-01");
  assert.deepEqual(patch?.body, { sha: "commit-sha", force: true });
});

test("openFixturePr reports an existing pull request as skipped", async () => {
  const { fetchImpl } = fakeGitHub(githubHandler({ existingPr: true }));

  const result = await openFixturePr(SAMPLE_FIXTURE, { repo: "o/r", token: "tok", fetchImpl });

  assert.deepEqual(result, { status: "exists", branch: "fixture/pr-01" });
});

test("openFixturePr explains real failures", async () => {
  const badPr = fakeGitHub(githubHandler({ prError: "Validation Failed: base is invalid" }));
  await assert.rejects(
    () => openFixturePr(SAMPLE_FIXTURE, { repo: "o/r", token: "tok", fetchImpl: badPr.fetchImpl }),
    /Open PR for fixture\/pr-01 failed: Validation Failed: base is invalid/,
  );

  const noBase = fakeGitHub((method, path) => {
    if (method === "GET" && path === "/repos/o/r/git/ref/heads/main") return ghResponse(404, { message: "Not Found" });
    return undefined;
  });
  await assert.rejects(
    () => openFixturePr(SAMPLE_FIXTURE, { repo: "o/r", token: "tok", fetchImpl: noBase.fetchImpl }),
    /Read base branch "main" failed: Not Found/,
  );
});

test("loadFixtures reads the generated fixture PRs in order", async () => {
  const fixtures = await loadFixtures("fixtures/prs");

  assert.equal(fixtures.length, 40);
  assert.equal(fixtures[0]?.meta.pr, 1);
  assert.equal(fixtures[39]?.meta.pr, 40);

  const first = fixtures[0];
  assert.deepEqual(first?.meta.branch, "fixture/pr-01");
  const paths = first?.files.map((file) => file.path).sort();
  assert.deepEqual(paths, ["src/calc.js", "tests/calc.test.js"]);
  assert.ok(first?.files.find((file) => file.path === "src/calc.js")?.content.includes("clamp"));

  assert.deepEqual(fixtures[12]?.meta.delete, ["tests/format.test.js"]);
  assert.equal(fixtures[32]?.meta.issue?.number, 109);
  assert.equal(fixtures[36]?.meta.category, "salvageable");
});

test("runReplay --dry-run prints the schedule without a token or network", async () => {
  const logs: string[] = [];
  const summary = await runReplay({
    repo: "o/r",
    token: "",
    dryRun: true,
    count: 3,
    everyMinutes: 10,
    log: (line) => logs.push(line),
    sleep: async () => {
      throw new Error("dry-run must not sleep");
    },
  });

  assert.deepEqual(summary.planned, [1, 2, 3]);
  assert.deepEqual(summary.opened, []);
  assert.deepEqual(summary.skipped, []);
  assert.deepEqual(summary.failed, []);
  assert.ok(logs.some((line) => line.includes("T+0 min: would open fixture pr-01")));
  assert.ok(logs.some((line) => line.includes("T+10 min: would open fixture pr-02")));
  assert.ok(logs.some((line) => line.includes("T+20 min: would open fixture pr-03")));
  assert.ok(logs.every((line) => line.includes("[replay]")));
});

test("runReplay opens PRs on schedule, sleeps between them and writes the log file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slop-replay-"));
  try {
    const logPath = join(dir, "runs", "replay.log");
    const sleeps: number[] = [];
    let prNumber = 100;
    const { fetchImpl, calls } = fakeGitHub((method, path) => {
      if (method === "GET" && path === "/repos/o/r/git/ref/heads/main") return ghResponse(200, { object: { sha: "base-sha" } });
      if (method === "GET" && path === "/repos/o/r/git/commits/base-sha") return ghResponse(200, { tree: { sha: "base-tree" } });
      if (method === "POST" && path === "/repos/o/r/git/blobs") return ghResponse(201, { sha: "blob" });
      if (method === "POST" && path === "/repos/o/r/git/trees") return ghResponse(201, { sha: "tree" });
      if (method === "POST" && path === "/repos/o/r/git/commits") return ghResponse(201, { sha: "commit" });
      if (method === "POST" && path === "/repos/o/r/git/refs") return ghResponse(201, {});
      if (method === "POST" && path === "/repos/o/r/pulls") {
        prNumber += 1;
        return ghResponse(201, { number: prNumber, html_url: `https://github.com/o/r/pull/${prNumber}` });
      }
      return undefined;
    });
    const logs: string[] = [];

    const summary = await runReplay({
      repo: "o/r",
      token: "tok",
      count: 2,
      everyMinutes: 10,
      fetchImpl,
      logPath,
      log: (line) => logs.push(line),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    assert.deepEqual(summary.opened, [1, 2]);
    assert.deepEqual(summary.skipped, []);
    assert.deepEqual(summary.failed, []);
    assert.deepEqual(sleeps, [600_000]);
    assert.equal(calls.filter((call) => call.path === "/repos/o/r/pulls").length, 2);
    assert.ok(logs.some((line) => line.includes("opened fixture pr-01 as PR #101 https://github.com/o/r/pull/101")));
    assert.ok(logs.some((line) => line.includes("done: opened=2 skipped=0 failed=0")));

    const file = await readFile(logPath, "utf8");
    assert.ok(file.includes("[replay] opened fixture pr-02 as PR #102"));
    assert.ok(file.trimEnd().endsWith("failed=0"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReplay skips fixtures whose PR is already open", async () => {
  const { fetchImpl } = fakeGitHub((method, path) => {
    if (method === "GET" && path === "/repos/o/r/git/ref/heads/main") return ghResponse(200, { object: { sha: "base-sha" } });
    if (method === "GET" && path === "/repos/o/r/git/commits/base-sha") return ghResponse(200, { tree: { sha: "base-tree" } });
    if (method === "POST" && path === "/repos/o/r/git/blobs") return ghResponse(201, { sha: "blob" });
    if (method === "POST" && path === "/repos/o/r/git/trees") return ghResponse(201, { sha: "tree" });
    if (method === "POST" && path === "/repos/o/r/git/commits") return ghResponse(201, { sha: "commit" });
    if (method === "POST" && path === "/repos/o/r/git/refs") return ghResponse(201, {});
    if (method === "POST" && path === "/repos/o/r/pulls") {
      return ghResponse(422, { message: "A pull request already exists for o:fixture/pr-01." });
    }
    return undefined;
  });
  const logs: string[] = [];

  const summary = await runReplay({
    repo: "o/r",
    token: "tok",
    count: 1,
    fetchImpl,
    log: (line) => logs.push(line),
    sleep: async () => {},
  });

  assert.deepEqual(summary.opened, []);
  assert.deepEqual(summary.skipped, [1]);
  assert.deepEqual(summary.failed, []);
  assert.ok(logs.some((line) => line.includes("PR already open, skipped")));
});

test("runReplay keeps going after one fixture fails", async () => {
  let refCalls = 0;
  const { fetchImpl } = fakeGitHub((method, path) => {
    if (method === "GET" && path === "/repos/o/r/git/ref/heads/main") {
      refCalls += 1;
      if (refCalls === 1) return ghResponse(404, { message: "Not Found" });
      return ghResponse(200, { object: { sha: "base-sha" } });
    }
    if (method === "GET" && path === "/repos/o/r/git/commits/base-sha") return ghResponse(200, { tree: { sha: "base-tree" } });
    if (method === "POST" && path === "/repos/o/r/git/blobs") return ghResponse(201, { sha: "blob" });
    if (method === "POST" && path === "/repos/o/r/git/trees") return ghResponse(201, { sha: "tree" });
    if (method === "POST" && path === "/repos/o/r/git/commits") return ghResponse(201, { sha: "commit" });
    if (method === "POST" && path === "/repos/o/r/git/refs") return ghResponse(201, {});
    if (method === "POST" && path === "/repos/o/r/pulls") return ghResponse(201, { number: 7, html_url: "https://github.com/o/r/pull/7" });
    return undefined;
  });
  const logs: string[] = [];

  const summary = await runReplay({
    repo: "o/r",
    token: "tok",
    count: 2,
    fetchImpl,
    log: (line) => logs.push(line),
    sleep: async () => {},
  });

  assert.deepEqual(summary.opened, [2]);
  assert.equal(summary.failed.length, 1);
  assert.equal(summary.failed[0]?.pr, 1);
  assert.match(summary.failed[0]?.error ?? "", /Read base branch "main" failed: Not Found/);
  assert.ok(logs.some((line) => line.includes("fixture pr-01 FAILED")));
  assert.ok(logs.some((line) => line.includes("done: opened=1 skipped=0 failed=1")));
});

test("runReplay --start and --once pick the right fixtures", async () => {
  const logs: string[] = [];
  const summary = await runReplay({
    repo: "o/r",
    token: "",
    dryRun: true,
    start: 37,
    count: 10,
    once: true,
    log: (line) => logs.push(line),
    sleep: async () => {},
  });

  assert.deepEqual(summary.planned, [37, 38, 39, 40]);
  assert.equal(logs.length, 4);
  assert.ok(logs.every((line) => line.includes("T+0 min")));
  assert.ok(logs[0]?.includes("fixture pr-37"));
});

test("runReplay needs a token and a valid repo", async () => {
  await assert.rejects(() => runReplay({ repo: "o/r", token: "  ", count: 1 }), /GITHUB_TOKEN is missing/);
  await assert.rejects(() => runReplay({ repo: "calc-kit", token: "tok", count: 1 }), /GITHUB_REPO must look like owner\/name/);
});
