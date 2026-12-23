// Verifier agent (Person 3): checks out a PR, runs its tests and reads the
// SonarQube Cloud result. The pipeline uses its verdict:
//   "slop"        -> tests failed, or the quality gate failed
//   "needs_human" -> could not check out, install failed, or no SonarQube result
//   "good"        -> tests pass and the quality gate passes
// Other agents (cheatCheck, issueMatch) can still downgrade a "good" PR later.

import { spawn } from "node:child_process";
import { join } from "node:path";
import type { PrJob, SonarIssue, Verdict } from "../types.ts";
import { parseCommand } from "./command.ts";
import type { SonarGateResult, SonarReader, SonarTarget } from "../tools/sonar.ts";

export { parseCommand } from "./command.ts";

export type CommandResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

export type CommandOptions = { cwd: string; timeoutMs: number };

export type CommandRunner = (command: string, args: string[], options: CommandOptions) => Promise<CommandResult>;

const MAX_OUTPUT_CHARS = 64_000;

function quoteWindows(arg: string): string {
  if (arg === "") return '""';
  if (!/[\s"&|<>^]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/** Default runner: runs a real command with a timeout. Keeps the last 64k of output. */
export const runCommand: CommandRunner = (command, args, options) =>
  new Promise((resolve) => {
    let child;
    try {
      if (process.platform === "win32" && command !== "git") {
        const line = [command, ...args].map(quoteWindows).join(" ");
        child = spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", line], {
          cwd: options.cwd,
          env: process.env,
          windowsHide: true,
        });
      } else {
        child = spawn(command, args, { cwd: options.cwd, env: process.env });
      }
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: (error as Error).message, timedOut: false });
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const keep = (current: string, chunk: string): string => {
      const next = current + chunk;
      return next.length > MAX_OUTPUT_CHARS ? next.slice(next.length - MAX_OUTPUT_CHARS) : next;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = keep(stdout, chunk.toString());
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = keep(stderr, chunk.toString());
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === "win32" && child.pid !== undefined) {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // The process may already be gone.
      }
    }, options.timeoutMs);

    const finish = (code: number | null, extraError = ""): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr: extraError !== "" ? keep(stderr, extraError) : stderr, timedOut });
    };

    child.on("error", (error) => {
      finish(null, error.message);
    });
    child.on("close", (code) => {
      finish(code);
    });
  });

export type VerifierSettings = {
  /** Local clone of the fork where PR branches are checked out. */
  repoDir: string;
  /** Directory for temporary worktrees. */
  workRoot: string;
  /** Command that installs dependencies inside the checked out PR. */
  installCommand: string;
  /** Command that runs the PR's tests. */
  testCommand: string;
  /** Timeout for install and test commands. */
  commandTimeoutMs: number;
  /** How long waitForGate may poll for the SonarQube gate. */
  sonarTimeoutMs: number;
  /** Keep the worktree after the check (for debugging). */
  keepWorktree: boolean;
};

export const defaultVerifierSettings: VerifierSettings = {
  repoDir: "state/repo",
  workRoot: "state/work",
  installCommand: "npm install --no-audit --no-fund",
  testCommand: "npm test",
  commandTimeoutMs: 10 * 60_000,
  sonarTimeoutMs: 15 * 60_000,
  keepWorktree: false,
};

export type VerifierDeps = {
  sonar: SonarReader;
  run?: CommandRunner;
  settings?: Partial<VerifierSettings>;
  log?: (line: string) => void;
  now?: () => number;
};

export type VerifyVerdict = "good" | "slop" | "needs_human";

export type VerifyResult = {
  pr: number;
  testsPass?: boolean;
  sonarGate?: "passed" | "failed";
  verdict: VerifyVerdict;
  evidence: string[];
  issues: SonarIssue[];
  testOutputTail: string;
  durationMs: number;
};

const GIT_TIMEOUT_MS = 2 * 60_000;
const TAIL_CHARS = 2000;

function tail(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(trimmed.length - max).trim();
}

function firstLine(text: string, max = 160): string {
  const line = text
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item !== "");
  if (!line) return "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** Find the most useful failure line in test output (for evidence). */
export function findFailureLine(output: string): string {
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  const interesting = lines.find(
    (line) => /^(?:not ok\b|✖|×|FAIL\b)/.test(line) || /AssertionError|Error:/.test(line),
  );
  if (!interesting) return "";
  return interesting.length > 140 ? `${interesting.slice(0, 140)}…` : interesting;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) {
    const seconds = ms / 1000;
    return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)} s`;
  }
  const minutes = ms / 60_000;
  return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} min`;
}

export function describeIssues(issues: SonarIssue[]): string {
  const counts = new Map<string, number>();
  for (const issue of issues) {
    counts.set(issue.severity, (counts.get(issue.severity) ?? 0) + 1);
  }
  const order = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];
  const parts: string[] = [];
  for (const severity of order) {
    const count = counts.get(severity);
    if (count) parts.push(`${count} ${severity.toLowerCase()}`);
  }
  for (const [severity, count] of counts) {
    if (!order.includes(severity)) parts.push(`${count} ${severity.toLowerCase()}`);
  }
  const noun = issues.length === 1 ? "issue" : "issues";
  const detail = parts.length > 0 ? ` (${parts.join(", ")})` : "";
  return `SonarQube: ${issues.length} open ${noun}${detail}`;
}

export function describeCondition(condition: { metric: string; actual?: string; comparator?: string; threshold?: string }): string {
  const actual = condition.actual ?? "?";
  const limit = `${condition.comparator ?? ""} ${condition.threshold ?? "?"}`.trim();
  return `${condition.metric} is ${actual}, gate needs ${limit}`;
}

/** Build the shared Verdict fields that the verifier fills. */
export function toVerdict(result: VerifyResult): Verdict {
  const verdict: Verdict = {
    pr: result.pr,
    verdict: result.verdict,
    evidence: [...result.evidence],
  };
  if (result.testsPass !== undefined) verdict.testsPass = result.testsPass;
  if (result.sonarGate !== undefined) verdict.sonarGate = result.sonarGate;
  return verdict;
}

/**
 * Check out the PR, run its tests, read the SonarQube gate and open issues.
 * Never throws for expected failures: they become evidence + a "needs_human" / "slop" verdict.
 */
export async function verifyPr(job: PrJob, deps: VerifierDeps): Promise<VerifyResult> {
  const settings: VerifierSettings = { ...defaultVerifierSettings, ...deps.settings };
  const run = deps.run ?? runCommand;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});

  const pr = job.pr;
  if (!Number.isInteger(pr) || pr <= 0) {
    throw new Error(`Invalid PR number: ${String(pr)}`);
  }

  const started = now();
  const worktree = join(settings.workRoot, `pr-${pr}`);
  const gitBase = ["-C", settings.repoDir];

  const evidence: string[] = [];
  let testsPass: boolean | undefined;
  let sonarGate: "passed" | "failed" | undefined;
  let issues: SonarIssue[] = [];
  let testOutputTail = "";
  let verdict: VerifyVerdict = "good";
  let checkedOut = false;

  try {
    // 1. Check out the PR head in its own worktree.
    log(`verifier: PR #${pr}: checkout`);
    const fetch = await run(
      "git",
      [...gitBase, "fetch", "--no-tags", "origin", `+refs/pull/${pr}/head:refs/remotes/origin/pr-${pr}`],
      { cwd: settings.repoDir, timeoutMs: GIT_TIMEOUT_MS },
    );
    if (fetch.timedOut) {
      evidence.push(`could not check out PR #${pr}: git fetch timed out`);
      verdict = "needs_human";
    } else if (fetch.code !== 0) {
      evidence.push(`could not check out PR #${pr}: ${firstLine(fetch.stderr || fetch.stdout) || `git fetch exited ${String(fetch.code)}`}`);
      verdict = "needs_human";
    } else {
      await run("git", [...gitBase, "worktree", "remove", "--force", worktree], {
        cwd: settings.repoDir,
        timeoutMs: GIT_TIMEOUT_MS,
      });
      await run("git", [...gitBase, "worktree", "prune"], { cwd: settings.repoDir, timeoutMs: GIT_TIMEOUT_MS });
      const add = await run(
        "git",
        [...gitBase, "worktree", "add", "--detach", worktree, `refs/remotes/origin/pr-${pr}`],
        { cwd: settings.repoDir, timeoutMs: GIT_TIMEOUT_MS },
      );
      if (add.timedOut) {
        evidence.push(`could not create a worktree for PR #${pr}: git worktree timed out`);
        verdict = "needs_human";
      } else if (add.code !== 0) {
        evidence.push(`could not create a worktree for PR #${pr}: ${firstLine(add.stderr || add.stdout) || `git worktree exited ${String(add.code)}`}`);
        verdict = "needs_human";
      } else {
        checkedOut = true;
      }
    }

    // 2. Install dependencies and run the tests.
    if (checkedOut) {
      let installOk = false;
      log(`verifier: PR #${pr}: install (${settings.installCommand})`);
      const install = parseCommand(settings.installCommand);
      const installResult = await run(install.command, install.args, {
        cwd: worktree,
        timeoutMs: settings.commandTimeoutMs,
      });
      if (installResult.timedOut) {
        evidence.push(`dependency install timed out after ${formatDuration(settings.commandTimeoutMs)}`);
        verdict = "needs_human";
      } else if (installResult.code !== 0) {
        const detail = firstLine(installResult.stderr || installResult.stdout);
        evidence.push(`dependency install failed (exit ${String(installResult.code)}${detail ? `: ${detail}` : ""})`);
        verdict = "needs_human";
      } else {
        installOk = true;
      }

      if (installOk) {
        log(`verifier: PR #${pr}: tests (${settings.testCommand})`);
        const test = parseCommand(settings.testCommand);
        const testResult = await run(test.command, test.args, {
          cwd: worktree,
          timeoutMs: settings.commandTimeoutMs,
        });
        testOutputTail = tail(`${testResult.stdout}\n${testResult.stderr}`, TAIL_CHARS);
        if (testResult.timedOut) {
          testsPass = false;
          evidence.push(`tests timed out after ${formatDuration(settings.commandTimeoutMs)}`);
          verdict = "slop";
        } else if (testResult.code === 0) {
          testsPass = true;
        } else {
          testsPass = false;
          const line = findFailureLine(`${testResult.stdout}\n${testResult.stderr}`);
          evidence.push(`tests failed (exit ${String(testResult.code ?? "?")}${line ? `: ${line}` : ""})`);
          verdict = "slop";
        }
      }
    }

    // 3. Read the SonarQube result for the PR.
    if (checkedOut) {
      const target: SonarTarget = { pullRequest: pr };
      let gate: SonarGateResult | null = null;
      let sonarError = "";

      log(`verifier: PR #${pr}: sonar quality gate`);
      try {
        // If tests already failed the PR is slop: only peek once, do not wait.
        gate = testsPass === true ? await deps.sonar.waitForGate(target) : await deps.sonar.getGate(target);
      } catch (error) {
        sonarError = (error as Error).message;
      }

      if (sonarError !== "") {
        evidence.push(`SonarQube check failed: ${sonarError}`);
        if (verdict === "good") verdict = "needs_human";
      } else if (gate) {
        sonarGate = gate.status;
        if (gate.status === "failed") {
          const failing = gate.conditions.filter((condition) => {
            const status = condition.status.toUpperCase();
            return status === "ERROR" || status === "FAIL" || status === "WARN";
          });
          const detail = failing.map(describeCondition).join("; ");
          evidence.push(`SonarQube quality gate failed${detail ? `: ${detail}` : ""}`);
          if (verdict === "good") verdict = "slop";
        }
      } else if (testsPass === true) {
        evidence.push(
          `SonarQube quality gate not found for PR #${pr} after ${formatDuration(settings.sonarTimeoutMs)}`,
        );
        verdict = "needs_human";
      }

      try {
        issues = await deps.sonar.getIssues(target);
        if (issues.length > 0) evidence.push(describeIssues(issues));
      } catch (error) {
        evidence.push(`could not read SonarQube issues: ${(error as Error).message}`);
      }
    }

    if (verdict === "good") {
      evidence.push("tests passed; SonarQube quality gate passed");
    }
  } finally {
    if (checkedOut && !settings.keepWorktree) {
      await run("git", [...gitBase, "worktree", "remove", "--force", worktree], {
        cwd: settings.repoDir,
        timeoutMs: GIT_TIMEOUT_MS,
      });
    }
  }

  const result: VerifyResult = {
    pr,
    verdict,
    evidence,
    issues,
    testOutputTail,
    durationMs: now() - started,
  };
  if (testsPass !== undefined) result.testsPass = testsPass;
  if (sonarGate !== undefined) result.sonarGate = sonarGate;
  log(`verifier: PR #${pr}: verdict=${verdict} testsPass=${String(testsPass)} sonarGate=${String(sonarGate)}`);
  return result;
}
