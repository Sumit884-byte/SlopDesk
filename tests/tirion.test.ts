import test from "node:test";
import assert from "node:assert/strict";
import { buildTirionArgs, runTirion } from "../src/tools/tirion.ts";
import type { CommandRunner } from "../src/agents/verifier.ts";

test("buildTirionArgs runs headless in build mode inside the worktree", () => {
  const args = buildTirionArgs({ cwd: "state/work/salvage-pr-37", prompt: "-fix it", timeoutMs: 90_500 });
  assert.deepEqual(args.slice(0, 2), ["-C", "state/work/salvage-pr-37"]);
  const flag = (name: string) => args[args.indexOf(name) + 1];
  assert.equal(flag("--mode"), "build");
  assert.equal(flag("--access"), "workspace");
  assert.equal(flag("--prompt-permission-mode"), "allow-and-record");
  assert.equal(flag("--format"), "text");
  assert.equal(flag("--timeout"), "91");
  assert.ok(args.includes("--no-subagents"));
  // The prompt is a separate argument, so a leading "-" is safe.
  assert.deepEqual(args.slice(-2), ["--prompt", "-fix it"]);
});

test("buildTirionArgs passes optional settings through", () => {
  const args = buildTirionArgs({
    cwd: ".",
    prompt: "p",
    timeoutMs: 1000,
    mode: "plan",
    access: "manual",
    reasoningEffort: "high",
    extraArgs: ["--config-set", "night"],
  });
  assert.equal(args[args.indexOf("--mode") + 1], "plan");
  assert.equal(args[args.indexOf("--reasoning-effort") + 1], "high");
  assert.ok(args.includes("night"));
});

test("runTirion returns the answer and gives the process a grace period", async () => {
  const calls: Array<{ command: string; timeoutMs: number; cwd: string }> = [];
  const run: CommandRunner = async (command, _args, options) => {
    calls.push({ command, timeoutMs: options.timeoutMs, cwd: options.cwd });
    return { code: 0, stdout: "  Fixed the expected value.\n", stderr: "permission: write src/a.js\n", timedOut: false };
  };
  let clock = 1000;
  const result = await runTirion({ cwd: "wt", prompt: "p", timeoutMs: 60_000, bin: "/opt/tirion" }, run, () => (clock += 500));
  assert.deepEqual(calls, [{ command: "/opt/tirion", timeoutMs: 90_000, cwd: "wt" }]);
  assert.equal(result.ok, true);
  assert.equal(result.answer, "Fixed the expected value.");
  assert.equal(result.log, "permission: write src/a.js");
  assert.equal(result.durationMs, 500);
});

test("runTirion reports failures and timeouts without throwing", async () => {
  const failed = await runTirion({ cwd: ".", prompt: "p", timeoutMs: 1 }, async () => ({
    code: 2, stdout: "", stderr: "no provider", timedOut: false,
  }));
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 2);
  const slow = await runTirion({ cwd: ".", prompt: "p", timeoutMs: 1 }, async () => ({
    code: null, stdout: "", stderr: "", timedOut: true,
  }));
  assert.equal(slow.ok, false);
  assert.equal(slow.timedOut, true);
});
