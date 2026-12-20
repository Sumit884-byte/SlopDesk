// Tirion wrapper (Person 2): runs `tirion --prompt` headlessly inside a PR worktree.
// See `tirion help headless`. The salvager uses this to repair one problem in a PR;
// the repair is only kept if tests and SonarQube pass afterwards (that is checked elsewhere).

import { runCommand, type CommandRunner } from "../agents/verifier.ts";

export type TirionOptions = {
  /** Worktree Tirion works in (passed as -C). */
  cwd: string;
  prompt: string;
  /** Wall-clock limit for the whole run. */
  timeoutMs: number;
  /** Binary to run (default "tirion", or TIRION_BIN). */
  bin?: string;
  /** Session mode. "build" lets Tirion edit files. */
  mode?: "ask" | "plan" | "build" | "orchestrate" | "freehand";
  /** Access level. "workspace" keeps edits inside the worktree. */
  access?: "manual" | "workspace" | "auto" | "full";
  reasoningEffort?: string;
  /** Extra CLI arguments, for example ["--config-set", "night"]. */
  extraArgs?: string[];
};

export type TirionResult = {
  ok: boolean;
  code: number | null;
  timedOut: boolean;
  /** Tirion's answer (stdout), trimmed. */
  answer: string;
  /** Diagnostics and permission lines (stderr), trimmed. */
  log: string;
  durationMs: number;
};

export type TirionRunner = (options: TirionOptions) => Promise<TirionResult>;

/** Build the argument list for a headless Tirion run. */
export function buildTirionArgs(options: TirionOptions): string[] {
  const seconds = Math.max(1, Math.ceil(options.timeoutMs / 1000));
  const args = [
    "-C",
    options.cwd,
    "--mode",
    options.mode ?? "build",
    "--access",
    options.access ?? "workspace",
    // There is no person to ask at night: allow in-workspace requests once and log them.
    "--prompt-permission-mode",
    "allow-and-record",
    "--no-subagents",
    "--no-memory-auto-save",
    "--format",
    "text",
    "--timeout",
    String(seconds),
  ];
  if (options.reasoningEffort) args.push("--reasoning-effort", options.reasoningEffort);
  if (options.extraArgs) args.push(...options.extraArgs);
  args.push("--prompt", options.prompt);
  return args;
}

/** Run Tirion headlessly. Never throws: failures come back as ok: false. */
export async function runTirion(
  options: TirionOptions,
  run: CommandRunner = runCommand,
  now: () => number = Date.now,
): Promise<TirionResult> {
  const bin = options.bin ?? process.env.TIRION_BIN ?? "tirion";
  const started = now();
  // Give the process a little longer than Tirion's own --timeout so it can wrap up cleanly.
  const result = await run(bin, buildTirionArgs(options), {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs + 30_000,
  });
  return {
    ok: !result.timedOut && result.code === 0,
    code: result.code,
    timedOut: result.timedOut,
    answer: result.stdout.trim(),
    log: result.stderr.trim(),
    durationMs: now() - started,
  };
}
