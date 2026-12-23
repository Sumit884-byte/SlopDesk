import test from "node:test";
import assert from "node:assert/strict";
import { SonarClient, SonarError, normalizeGateStatus, normalizeIssue } from "../src/tools/sonar.ts";
import type { FetchLike, FetchResponse } from "../src/tools/sonar.ts";

function jsonResponse(body: unknown, status = 200): FetchResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

type Call = { url: string; init?: { method?: string; headers?: Record<string, string> } };

function fakeFetch(handler: (url: URL, call: Call) => FetchResponse | Promise<FetchResponse>): {
  fetchImpl: FetchLike;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const call: Call = { url, ...(init ? { init } : {}) };
    calls.push(call);
    return handler(new URL(url), call);
  };
  return { fetchImpl, calls };
}

test("normalizeGateStatus maps SonarQube statuses", () => {
  assert.equal(normalizeGateStatus("OK"), "passed");
  assert.equal(normalizeGateStatus("ok"), "passed");
  assert.equal(normalizeGateStatus("ERROR"), "failed");
  assert.equal(normalizeGateStatus("WARN"), "failed");
  assert.equal(normalizeGateStatus("NONE"), null);
  assert.equal(normalizeGateStatus("WHAT"), null);
});

test("normalizeIssue keeps valid issues and rejects issues without a message", () => {
  const issue = normalizeIssue({
    key: "AX1",
    rule: "javascript:S1234",
    severity: "CRITICAL",
    type: "BUG",
    message: "Fix this",
    component: "calc-kit:src/calc.js",
    line: 12,
  });
  assert.deepEqual(issue, {
    key: "AX1",
    rule: "javascript:S1234",
    severity: "CRITICAL",
    type: "BUG",
    message: "Fix this",
    component: "calc-kit:src/calc.js",
    line: 12,
  });
  assert.equal(normalizeIssue({ key: "AX2", message: "" }), null);
  assert.equal(normalizeIssue({ key: "AX3" }), null);
  const withoutLine = normalizeIssue({ message: "No line" });
  assert.equal(withoutLine?.line, undefined);
  assert.equal(withoutLine?.severity, "UNKNOWN");
});

test("getGate calls the right URL with a bearer token and maps conditions", async () => {
  const { fetchImpl, calls } = fakeFetch(() =>
    jsonResponse({
      projectStatus: {
        status: "ERROR",
        conditions: [
          {
            metricKey: "new_coverage",
            status: "ERROR",
            comparator: "LT",
            errorThreshold: "80",
            actualValue: "42.0",
          },
          { metricKey: "new_bugs", status: "OK" },
        ],
      },
    }),
  );
  const client = new SonarClient({ token: "s3cret", projectKey: "team_calc-kit", fetchImpl });

  const gate = await client.getGate({ pullRequest: 12 });

  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  const url = new URL(call.url);
  assert.equal(url.origin + url.pathname, "https://sonarcloud.io/api/qualitygates/project_status");
  assert.equal(url.searchParams.get("projectKey"), "team_calc-kit");
  assert.equal(url.searchParams.get("pullRequest"), "12");
  assert.equal(call.init?.method, "GET");
  assert.equal(call.init?.headers?.authorization, "Bearer s3cret");

  assert.deepEqual(gate, {
    status: "failed",
    raw: "ERROR",
    conditions: [
      { metric: "new_coverage", status: "ERROR", comparator: "LT", threshold: "80", actual: "42.0" },
      { metric: "new_bugs", status: "OK", comparator: undefined, threshold: undefined, actual: undefined },
    ],
  });
});

test("getGate can target a branch and strips trailing slashes from the host", async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({ projectStatus: { status: "OK", conditions: [] } }));
  const client = new SonarClient({
    token: "t",
    projectKey: "p",
    hostUrl: "https://sonar.example.com///",
    fetchImpl,
  });

  const gate = await client.getGate({ branch: "main" });

  assert.equal(gate?.status, "passed");
  const call = calls[0];
  assert.ok(call);
  const url = new URL(call.url);
  assert.equal(url.origin + url.pathname, "https://sonar.example.com/api/qualitygates/project_status");
  assert.equal(url.searchParams.get("branch"), "main");
  assert.equal(url.searchParams.get("pullRequest"), null);
});

test("getGate returns null when SonarQube has no result yet", async () => {
  const notAnalyzed = new SonarClient({
    token: "t",
    projectKey: "p",
    fetchImpl: fakeFetch(() => jsonResponse({ projectStatus: { status: "NONE", conditions: [] } })).fetchImpl,
  });
  assert.equal(await notAnalyzed.getGate({ pullRequest: 1 }), null);

  const notFound = new SonarClient({
    token: "t",
    projectKey: "p",
    fetchImpl: fakeFetch(() => jsonResponse({ errors: [{ msg: "not found" }] }, 404)).fetchImpl,
  });
  assert.equal(await notFound.getGate({ pullRequest: 1 }), null);

  const emptyBody = new SonarClient({
    token: "t",
    projectKey: "p",
    fetchImpl: fakeFetch(() => jsonResponse({})).fetchImpl,
  });
  assert.equal(await emptyBody.getGate({ pullRequest: 1 }), null);
});

test("getGate throws a clear SonarError for auth errors, server errors and network errors", async () => {
  for (const status of [401, 403]) {
    const client = new SonarClient({
      token: "bad",
      projectKey: "p",
      fetchImpl: fakeFetch(() => jsonResponse({ errors: [] }, status)).fetchImpl,
    });
    await assert.rejects(
      () => client.getGate({ pullRequest: 1 }),
      (error: unknown) => error instanceof SonarError && /token/i.test(error.message) && error.status === status,
    );
  }

  const server = new SonarClient({
    token: "t",
    projectKey: "p",
    fetchImpl: fakeFetch(() => jsonResponse({}, 500)).fetchImpl,
  });
  await assert.rejects(
    () => server.getGate({ pullRequest: 1 }),
    (error: unknown) => error instanceof SonarError && error.status === 500 && /HTTP 500/.test(error.message),
  );

  const offline = new SonarClient({
    token: "t",
    projectKey: "p",
    fetchImpl: async () => {
      throw new Error("getaddrinfo ENOTFOUND sonarcloud.io");
    },
  });
  await assert.rejects(
    () => offline.getGate({ pullRequest: 1 }),
    (error: unknown) => error instanceof SonarError && /ENOTFOUND/.test(error.message),
  );
});

test("getIssues maps issues and reads every page", async () => {
  const page1 = Array.from({ length: 100 }, (_, index) => ({
    key: `k${index}`,
    rule: "javascript:S1",
    severity: index === 0 ? "BLOCKER" : "MINOR",
    type: "CODE_SMELL",
    message: `Issue ${index}`,
    component: "calc-kit:src/calc.js",
    line: index + 1,
  }));
  const page2 = page1.slice(0, 50).map((issue, index) => ({ ...issue, key: `p2-${index}` }));

  const { fetchImpl, calls } = fakeFetch((url) => {
    const page = url.searchParams.get("p");
    if (page === "1") return jsonResponse({ issues: page1, total: 150, paging: { pageIndex: 1, total: 150 } });
    return jsonResponse({ issues: page2, total: 150, paging: { pageIndex: 2, total: 150 } });
  });
  const client = new SonarClient({ token: "t", projectKey: "p", fetchImpl });

  const issues = await client.getIssues({ pullRequest: 9 });

  assert.equal(issues.length, 150);
  assert.equal(issues[0]?.severity, "BLOCKER");
  assert.equal(issues[0]?.line, 1);
  assert.equal(issues[149]?.key, "p2-49");
  assert.equal(calls.length, 2);
  const first = calls[0];
  assert.ok(first);
  const firstUrl = new URL(first.url);
  assert.equal(firstUrl.pathname, "/api/issues/search");
  assert.equal(firstUrl.searchParams.get("resolved"), "false");
  assert.equal(firstUrl.searchParams.get("ps"), "100");
  assert.equal(firstUrl.searchParams.get("componentKeys"), "p");
  assert.equal(firstUrl.searchParams.get("projectKey"), null);
  assert.equal(firstUrl.searchParams.get("pullRequest"), "9");
});

test("getIssues stops at options.max and skips the request for max 0", async () => {
  const page = Array.from({ length: 100 }, (_, index) => ({
    key: `k${index}`,
    severity: "MAJOR",
    message: `Issue ${index}`,
  }));
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({ issues: page, total: 100 }));

  const limited = await new SonarClient({ token: "t", projectKey: "p", fetchImpl }).getIssues(
    { branch: "feature" },
    { max: 10 },
  );
  assert.equal(limited.length, 10);
  assert.equal(calls.length, 1);

  const none = await new SonarClient({ token: "t", projectKey: "p", fetchImpl }).getIssues(
    { branch: "feature" },
    { max: 0 },
  );
  assert.deepEqual(none, []);
  assert.equal(calls.length, 1);
});

test("getIssues throws SonarError on auth and server errors", async () => {
  for (const status of [401, 500]) {
    const client = new SonarClient({
      token: "t",
      projectKey: "p",
      fetchImpl: fakeFetch(() => jsonResponse({}, status)).fetchImpl,
    });
    await assert.rejects(
      () => client.getIssues({ pullRequest: 1 }),
      (error: unknown) => error instanceof SonarError && error.status === status,
    );
  }
});

test("waitForGate polls with sleep until the gate shows up", async () => {
  let time = 0;
  const sleeps: number[] = [];
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    if (calls < 3) return jsonResponse({ projectStatus: { status: "NONE", conditions: [] } });
    return jsonResponse({ projectStatus: { status: "OK", conditions: [] } });
  };
  const client = new SonarClient({
    token: "t",
    projectKey: "p",
    fetchImpl,
    pollMs: 1000,
    timeoutMs: 10_000,
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
    },
  });

  const gate = await client.waitForGate({ pullRequest: 7 });

  assert.equal(gate?.status, "passed");
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [1000, 1000]);
});

test("waitForGate returns null when the timeout is reached", async () => {
  let time = 0;
  const sleeps: number[] = [];
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    return jsonResponse({ projectStatus: { status: "NONE", conditions: [] } });
  };
  const client = new SonarClient({
    token: "t",
    projectKey: "p",
    fetchImpl,
    pollMs: 1000,
    timeoutMs: 3000,
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
    },
  });

  const gate = await client.waitForGate({ pullRequest: 7 });

  assert.equal(gate, null);
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [1000, 1000, 1000]);
});

test("waitForGate returns at once when the gate exists", async () => {
  let slept = 0;
  const client = new SonarClient({
    token: "t",
    projectKey: "p",
    fetchImpl: fakeFetch(() =>
      jsonResponse({
        projectStatus: {
          status: "ERROR",
          conditions: [{ metricKey: "new_vulnerabilities", status: "ERROR", errorThreshold: "0", actualValue: "1" }],
        },
      }),
    ).fetchImpl,
    sleep: async () => {
      slept += 1;
    },
  });

  const gate = await client.waitForGate({ pullRequest: 3 });

  assert.equal(gate?.status, "failed");
  assert.equal(slept, 0);
});
