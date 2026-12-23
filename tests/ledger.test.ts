import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "slop-desk-ledger-"));
}

const clock = () => new Date("2026-12-23T00:00:00Z");

test("a new ledger is empty and is written on the first change", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "sub", "ledger.json");
    const ledger = Ledger.open(path, clock);
    assert.deepEqual(ledger.entries(), []);
    assert.deepEqual(readdirSync(dir), []);
    ledger.start({ pr: 7, title: "x" });
    const saved = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(saved.version, 1);
    assert.equal(saved.entries["7"].status, "running");
    assert.equal(saved.entries["7"].startedAt, "2026-12-23T00:00:00.000Z");
    assert.deepEqual(readdirSync(join(dir, "sub")), ["ledger.json"], "no temporary file left behind");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpoints survive a reopen (the crash case)", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "ledger.json");
    const first = Ledger.open(path, clock);
    first.start({ pr: 3 });
    first.checkpoint(3, "fetch", { pr: 3, verdict: "good", evidence: [] });
    first.checkpoint(3, "dedup", { pr: 3, verdict: "good", evidence: ["e"] });
    first.checkpoint(3, "dedup", { pr: 3, verdict: "good", evidence: ["e"] });
    first.setFingerprint(3, { pr: 3, files: ["a"], shingles: ["x"] });

    const second = Ledger.open(path, clock);
    const entry = second.get(3);
    assert.equal(entry?.status, "running");
    assert.equal(entry?.step, "dedup");
    assert.deepEqual(entry?.steps, ["fetch", "dedup"]);
    assert.deepEqual(second.interrupted().map((item) => item.pr), [3]);
    assert.deepEqual(second.fingerprints(), [{ pr: 3, files: ["a"], shingles: ["x"] }]);
    assert.deepEqual(second.fingerprints(3), []);

    const resumed = second.start({ pr: 3, title: "now with title" });
    assert.equal(resumed.attempts, 2);
    assert.deepEqual(resumed.steps, ["fetch", "dedup"]);
    assert.equal(resumed.job.title, "now with title");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("finish, fail, duplicateOf and summary", () => {
  const ledger = Ledger.inMemory(clock);
  ledger.start({ pr: 1 });
  ledger.finish(1, { pr: 1, verdict: "good", evidence: [] });
  ledger.start({ pr: 2 });
  ledger.finish(2, { pr: 2, verdict: "duplicate", duplicateOf: 1, evidence: [] });
  ledger.start({ pr: 3 });
  ledger.fail(3, "boom");
  ledger.start({ pr: 4 });

  assert.ok(ledger.isDone(1));
  assert.equal(ledger.isDone(3), false);
  assert.equal(ledger.get(1)?.finishedAt, "2026-12-23T00:00:00.000Z");
  assert.equal(ledger.duplicateOf(2), 1);
  assert.equal(ledger.duplicateOf(1), undefined);
  assert.equal(ledger.duplicateOf(99), undefined);
  assert.equal(ledger.get(3)?.error, "boom");
  assert.deepEqual(ledger.failed().map((entry) => entry.pr), [3]);
  assert.deepEqual(ledger.summary(), { done: 2, running: 1, failed: 1 });

  const retried = ledger.start({ pr: 3 });
  assert.equal(retried.error, undefined);
  assert.equal(retried.attempts, 2);
});

test("changing a PR that was never started throws", () => {
  const ledger = Ledger.inMemory();
  assert.throws(() => ledger.checkpoint(5, "fetch", { pr: 5, verdict: "good", evidence: [] }), /not in the ledger/);
  assert.throws(() => ledger.finish(5, { pr: 5, verdict: "good", evidence: [] }), /not in the ledger/);
});

test("a broken ledger file is reported, not silently replaced", () => {
  const dir = tempDir();
  try {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{not json");
    assert.throws(() => Ledger.open(bad), /not valid JSON/);
    const wrong = join(dir, "wrong.json");
    writeFileSync(wrong, JSON.stringify({ version: 2 }));
    assert.throws(() => Ledger.open(wrong), /not a Slop Desk ledger/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
