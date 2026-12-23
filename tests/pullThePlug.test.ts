// Runs scripts/pull-the-plug.sh for real: the night shift is killed with SIGKILL in the middle
// of a PR and must resume it from its Omega checkpoint without repeating finished steps.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("pull the plug: kill -9 mid-PR, restart, the PR resumes and finishes once", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "slop-desk-plug-"));
  try {
    const result = spawnSync("bash", ["scripts/pull-the-plug.sh"], {
      encoding: "utf8",
      timeout: 120_000,
      env: {
        ...process.env,
        LEDGER: join(dir, "ledger.json"),
        STORE: join(dir, "omega", "runs.json"),
        VERDICTS: join(dir, "verdicts"),
        OUT_DIR: join(dir, "out"),
        PRS: "1,2",
        VERIFY_MS: "1500",
        KILL_AFTER_STEP: "dedup",
        WAIT_SECONDS: "60",
        NIGHT_CMD: `${process.execPath} --disable-warning=OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT tests/helpers/nightChild.ts`,
      },
    });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.match(output, /ok {3}PR #1 resumed after 'dedup'/);
    assert.match(output, /ok {3}step 'fetch' was not repeated/);
    assert.match(output, /ok {3}step 'dedup' was not repeated/);
    assert.match(output, /ok {3}PR #1 got exactly one verdict/);
    const ledger = JSON.parse(readFileSync(join(dir, "ledger.json"), "utf8"));
    assert.equal(ledger.entries["1"].status, "done");
    assert.equal(ledger.entries["1"].attempts, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
