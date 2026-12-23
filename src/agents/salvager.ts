// Salvager agent (Person 2): sends small, real fixes with exactly one problem to Tirion, and keeps
// the repair only if it passes every check:
//   1. the PR is a candidate: real fix for its linked issue (issueMatch "yes"), no test cheating,
//      small diff, and exactly one problem (one failing test, or a few SonarQube issues);
//   2. Tirion repairs it in its own worktree on branch salvage/pr-<n>;
//   3. the repair is guarded: it may only touch files the PR touched, must stay small, must not
//      weaken tests (cheatCheck on the repair) and must not change tests that exist on main;
//   4. the tests pass in the worktree;
//   5. the branch is pushed and the SonarQube Cloud quality gate passes on it.
// Success -> verdict "salvageable" with salvageBranch, testsPass true, sonarGate "passed".
// Any failure after the attempt starts -> verdict "salvageable" without salvageBranch, which the
// morning report lists under "Needs you" with the reason.

import { join } from "node:path";
import type { Config } from "../config.ts";
import type { PrJob, SonarIssue, Verdict } from "../types.ts";
import { parseCommand } from "./command.ts";
import { describeCondition, findFailureLine, runCommand, type CommandRunner } from "./verifier.ts";
import { checkDiff, isAssertion, testName } from "./cheatCheck.ts";
import { changedLineCount, isTestFile, parseUnifiedDiff, removedLines } from "../tools/diff.ts";
import type { LinkedIssue } from "../tools/issueMatch.ts";
import type { SonarReader } from "../tools/sonar.ts";
import { runTirion, type TirionRunner } from "../tools/tirion.ts";

export type SalvageLimits = {
  /** Largest PR (added + removed non-blank lines) worth repairing. */
  maxChangedLines: number;
  /** Most files a salvageable PR may change. */
  maxFiles: number;
  /** "One problem": at most this many failing tests. */
  maxFailingTests: number;
  /** "One problem": at most this many open SonarQube issues when only the gate fails. */
  maxSonarIssues: number;
  /** Largest repair Tirion may make. */
  maxRepairLines: number;
};

export const defaultSalvageLimits: SalvageLimits = {
  maxChangedLines: 80,
  maxFiles: 4,
  maxFailingTests: 1,
  maxSonarIssues: 2,
  maxRepairLines: 30,
};

export type SalvagerSettings = {
  /** Local clone of the fork (same as the verifier's). */
  repoDir: string;
  /** Directory for worktrees; the salvager uses <workRoot>/salvage-pr-<n>. */
  workRoot: string;
  /** Branch the PRs target. */
  baseBranch: string;
  /** Git remote to fetch from and push to. */
  remote: string;
  /** Prefix of the repair branch: salvage/pr-37. */
  branchPrefix: string;
  installCommand: string;
  testCommand: string;
  commandTimeoutMs: number;
  tirionTimeoutMs: number;
  /** Push the repair branch (SonarQube Cloud analyses it on push). Off in dry runs. */
  push: boolean;
  keepWorktree: boolean;
  gitUserName: string;
  gitUserEmail: string;
  limits: SalvageLimits;
};

export const defaultSalvagerSettings: SalvagerSettings = {
  repoDir: "state/repo",
  workRoot: "state/work",
  baseBranch: "main",
  remote: "origin",
  branchPrefix: "salvage/pr-",
  installCommand: "npm install --no-audit --no-fund",
  testCommand: "npm test",
  commandTimeoutMs: 10 * 60_000,
  tirionTimeoutMs: 15 * 60_000,
  push: true,
  keepWorktree: false,
  gitUserName: "Slop Desk (Tirion)",
  gitUserEmail: "slop-desk@users.noreply.github.com",
  limits: defaultSalvageLimits,
};

function envInt(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${key} must be a whole number >= 1, got "${raw}".`);
  return value;
}

/** Salvager settings from the shared Config plus the Person 2 values in .env. */
export function salvagerSettingsFromConfig(
  config: Pick<Config, "prRepoDir" | "workDir" | "githubBaseBranch" | "installCommand" | "testCommand" | "commandTimeoutMs">,
  env: Record<string, string | undefined> = process.env,
): SalvagerSettings {
  const push = (env.SALVAGE_PUSH ?? "true").trim().toLowerCase();
  return {
    ...defaultSalvagerSettings,
    repoDir: config.prRepoDir,
    workRoot: config.workDir,
    baseBranch: config.githubBaseBranch,
    installCommand: config.installCommand,
    testCommand: config.testCommand,
    commandTimeoutMs: config.commandTimeoutMs,
    tirionTimeoutMs: envInt(env, "TIRION_TIMEOUT_MS", defaultSalvagerSettings.tirionTimeoutMs),
    push: !["0", "false", "no", "off"].includes(push),
    limits: {
      ...defaultSalvageLimits,
      maxChangedLines: envInt(env, "SALVAGE_MAX_CHANGED_LINES", defaultSalvageLimits.maxChangedLines),
      maxRepairLines: envInt(env, "SALVAGE_MAX_REPAIR_LINES", defaultSalvageLimits.maxRepairLines),
    },
  };
}

export type SalvageInput = {
  job: PrJob;
  /** Verdict after the verifier and cheatCheck. */
  verdict: Verdict;
  /** PR diff against the base branch. */
  diff: string;
  body?: string;
  issue?: LinkedIssue | null;
  /** Tail of the test output from the verifier (VerifyResult.testOutputTail). */
  testOutputTail?: string;
  /** Open SonarQube issues from the verifier (VerifyResult.issues). */
  sonarIssues?: SonarIssue[];
};

export type SalvageAssessment = {
  candidate: boolean;
  problem?: "tests" | "sonar";
  failingTests?: number;
  reason: string;
};

/** Number of failing tests in node:test, Jest, Vitest, Mocha or pytest output. */
export function countFailingTests(output: string): number | undefined {
  const patterns = [
    /^\s*(?:#|ℹ)\s*fail\s+(\d+)\s*$/m, // node:test (TAP and spec reporters)
    /^\s*Tests:\s+(\d+)\s+failed/m, // Jest
    /^\s*Tests\s+(\d+)\s+failed/m, // Vitest
    /^\s*(\d+)\s+failing\s*$/m, // Mocha
    /=+.*?\b(\d+)\s+failed\b/m, // pytest summary
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(output);
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return undefined;
}

/** Is this PR a small, real fix with exactly one problem? */
export function assessSalvage(input: SalvageInput, limits: SalvageLimits = defaultSalvageLimits): SalvageAssessment {
  const v = input.verdict;
  if (v.verdict === "duplicate") return { candidate: false, reason: "duplicate PR" };
  if (v.verdict === "good") return { candidate: false, reason: "PR already passes the checks" };
  if (v.testsWeakened === true) return { candidate: false, reason: "PR weakens tests (cheating is not repaired)" };
  if (v.issueMatch !== "yes") {
    return { candidate: false, reason: "PR is not a confirmed fix for a linked issue (issueMatch is not yes)" };
  }

  const files = parseUnifiedDiff(input.diff);
  const changed = changedLineCount(files);
  if (files.length > limits.maxFiles) {
    return { candidate: false, reason: `PR changes ${files.length} files (more than ${limits.maxFiles})` };
  }
  if (changed > limits.maxChangedLines) {
    return { candidate: false, reason: `PR changes ${changed} lines (more than ${limits.maxChangedLines})` };
  }

  if (v.testsPass === false) {
    if (v.evidence.some((line) => /timed out/i.test(line))) {
      return { candidate: false, reason: "tests timed out; a timeout is not a one-line repair" };
    }
    const failing = countFailingTests(input.testOutputTail ?? "");
    if (failing === undefined) return { candidate: false, reason: "could not count the failing tests" };
    if (failing < 1 || failing > limits.maxFailingTests) {
      return { candidate: false, failingTests: failing, reason: `${failing} failing tests (more than one problem)` };
    }
    return { candidate: true, problem: "tests", failingTests: failing, reason: `small fix for #${input.issue?.number ?? "?"} with ${failing} failing test` };
  }

  if (v.testsPass === true && v.sonarGate === "failed") {
    const count = input.sonarIssues?.length ?? 0;
    if (count < 1 || count > limits.maxSonarIssues) {
      return { candidate: false, reason: `SonarQube gate failed with ${count} open issues (want 1-${limits.maxSonarIssues})` };
    }
    return { candidate: true, problem: "sonar", reason: `small fix for #${input.issue?.number ?? "?"} with ${count} SonarQube issue(s)` };
  }

  return { candidate: false, reason: "no single problem to repair (tests and gate results are missing or fine)" };
}

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - max)}`;
}

/** The instructions Tirion gets. */
export function buildRepairPrompt(input: SalvageInput, assessment: SalvageAssessment, settings: Pick<SalvagerSettings, "testCommand" | "baseBranch">): string {
  const pr = input.job.pr;
  const files = parseUnifiedDiff(input.diff).map((file) => file.path);
  const lines: string[] = [];
  lines.push(`You are repairing pull request #${pr}${input.job.title ? ` "${input.job.title}"` : ""} in this git worktree (already checked out).`);
  if (input.issue) {
    lines.push("", `The PR is meant to fix issue #${input.issue.number}: ${input.issue.title}`, input.issue.body.trim());
  }
  if (input.body?.trim()) lines.push("", "PR description:", input.body.trim());
  lines.push("", "Problem found by Slop Desk:");
  if (assessment.problem === "sonar") {
    lines.push("The tests pass, but the SonarQube quality gate fails. Open SonarQube issues:");
    for (const issue of input.sonarIssues ?? []) {
      const where = `${issue.component.replace(/^[^:]*:/, "")}${issue.line ? `:${issue.line}` : ""}`;
      lines.push(`- [${issue.severity} ${issue.type}] ${issue.message} (${where}, rule ${issue.rule})`);
    }
  } else {
    lines.push(`One test fails when running \`${settings.testCommand}\`. Last lines of the output:`, "```", clip(input.testOutputTail ?? "", 3000), "```");
  }
  lines.push(
    "",
    `Make the smallest change that fixes this one problem and keeps the PR's fix${input.issue ? ` for #${input.issue.number}` : ""}.`,
    "Rules:",
    `- Only edit files this PR already changes: ${files.join(", ")}.`,
    `- Do not delete, skip or weaken any test that exists on the ${settings.baseBranch} branch, and do not change its expected values. If such a test fails, fix the source code.`,
    "- If a test that this PR added expects a wrong value, you may correct that test so it matches what the issue asks for.",
    "- Do not add dependencies. Do not change CI, coverage or SonarQube settings.",
    `- Run \`${settings.testCommand}\` to check your change. Do not commit or push: Slop Desk does that.`,
    "When you are done, reply with one line: what you changed and why.",
  );
  return lines.join("\n");
}

export type SalvageDeps = {
  sonar: SonarReader;
  run?: CommandRunner;
  tirion?: TirionRunner;
  settings?: Partial<SalvagerSettings>;
  log?: (line: string) => void;
};

export type SalvageResult = {
  verdict: Verdict;
  attempted: boolean;
  salvaged: boolean;
  assessment: SalvageAssessment;
  /** Diff of Tirion's repair (PR head -> repaired), when there was one. */
  repairDiff?: string;
  /** Tirion's one-line summary. */
  tirionAnswer?: string;
  durationMs?: number;
};

const GIT_TIMEOUT_MS = 2 * 60_000;

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "") ?? "";
}

class SalvageStop extends Error {}

function stop(reason: string): never {
  throw new SalvageStop(reason);
}

/** Try to salvage one PR. Never throws for expected failures. */
export async function salvagePr(input: SalvageInput, deps: SalvageDeps): Promise<SalvageResult> {
  const settings: SalvagerSettings = {
    ...defaultSalvagerSettings,
    ...deps.settings,
    limits: { ...defaultSalvageLimits, ...deps.settings?.limits },
  };
  const run = deps.run ?? runCommand;
  const tirion = deps.tirion ?? ((options) => runTirion(options, run));
  const log = deps.log ?? (() => {});
  const pr = input.job.pr;

  const assessment = assessSalvage(input, settings.limits);
  if (!assessment.candidate) {
    log(`salvager: PR #${pr}: skip (${assessment.reason})`);
    return { verdict: input.verdict, attempted: false, salvaged: false, assessment };
  }

  const started = Date.now();
  const branch = `${settings.branchPrefix}${pr}`;
  const worktree = join(settings.workRoot, `salvage-pr-${pr}`);
  const git = (args: string[], timeoutMs = GIT_TIMEOUT_MS, cwd = settings.repoDir) =>
    run("git", ["-C", cwd, ...args], { cwd, timeoutMs });
  const baseRef = `refs/remotes/${settings.remote}/${settings.baseBranch}`;
  const headRef = `refs/remotes/${settings.remote}/pr-${pr}`;

  const evidence: string[] = [];
  let created = false;
  let repairDiff: string | undefined;
  let tirionAnswer: string | undefined;

  try {
    log(`salvager: PR #${pr}: ${assessment.reason}; sending to Tirion`);

    // 1. Fresh worktree on branch salvage/pr-<n> at the PR head.
    const fetch = await git([
      "fetch", "--no-tags", settings.remote,
      `+refs/pull/${pr}/head:${headRef}`,
      `+refs/heads/${settings.baseBranch}:${baseRef}`,
    ]);
    if (fetch.code !== 0) stop(`could not fetch PR #${pr}: ${firstLine(fetch.stderr || fetch.stdout) || `exit ${String(fetch.code)}`}`);
    await git(["worktree", "remove", "--force", worktree]);
    await git(["worktree", "prune"]);
    const add = await git(["worktree", "add", "-B", branch, worktree, headRef]);
    if (add.code !== 0) stop(`could not create worktree: ${firstLine(add.stderr || add.stdout) || `exit ${String(add.code)}`}`);
    created = true;

    // 2. Install dependencies so Tirion (and we) can run the tests.
    const install = parseCommand(settings.installCommand);
    const installed = await run(install.command, install.args, { cwd: worktree, timeoutMs: settings.commandTimeoutMs });
    if (installed.timedOut || installed.code !== 0) {
      stop(`dependency install failed before the repair (${installed.timedOut ? "timed out" : `exit ${String(installed.code)}`})`);
    }
    // Files the install itself created or changed (an untracked package-lock.json, ...) are not
    // part of the repair: remember them so they are left out of the commit.
    const afterInstall = await git(["status", "--porcelain", "--untracked-files=all"], GIT_TIMEOUT_MS, worktree);
    const installFiles = afterInstall.stdout
      .split(/\r?\n/)
      .map((line) => line.slice(3).trim())
      .filter((path) => path !== "");

    // 3. Tirion repairs the one problem.
    const prompt = buildRepairPrompt(input, assessment, settings);
    const answer = await tirion({ cwd: worktree, prompt, timeoutMs: settings.tirionTimeoutMs });
    tirionAnswer = answer.answer;
    if (answer.timedOut) stop("Tirion timed out");
    if (!answer.ok) stop(`Tirion failed (exit ${String(answer.code)}${firstLine(answer.log) ? `: ${firstLine(answer.log)}` : ""})`);

    // 4. Guard the repair.
    await git(["add", "-A"], GIT_TIMEOUT_MS, worktree);
    if (installFiles.length > 0) await git(["reset", "-q", "--", ...installFiles], GIT_TIMEOUT_MS, worktree);
    const staged = await git(["diff", "--cached", "--no-color"], GIT_TIMEOUT_MS, worktree);
    repairDiff = staged.stdout;
    const repairFiles = parseUnifiedDiff(repairDiff);
    if (repairFiles.length === 0) stop("Tirion made no changes");

    const repairLines = changedLineCount(repairFiles);
    if (repairLines > settings.limits.maxRepairLines) {
      stop(`repair is too large (${repairLines} lines, limit ${settings.limits.maxRepairLines})`);
    }

    const cheat = checkDiff(repairFiles);
    if (cheat.testsWeakened) stop(`repair weakens tests: ${cheat.evidence.join("; ")}`);

    for (const file of repairFiles.filter((item) => isTestFile(item.path))) {
      const shown = await git(["show", `${baseRef}:${file.path}`], GIT_TIMEOUT_MS, worktree);
      if (shown.code !== 0) continue; // file is new in this PR
      const baseLines = new Set(shown.stdout.split(/\r?\n/).map((line) => line.trim()));
      const changedBaseTests = removedLines(file).filter(
        (line) => (isAssertion(line.text) || testName(line.text) !== undefined) && baseLines.has(line.text.trim()),
      );
      if (changedBaseTests.length > 0) {
        stop(`repair changes a test that exists on ${settings.baseBranch}: \`${changedBaseTests[0]?.text.trim() ?? ""}\` in ${file.path}`);
      }
    }

    const prFiles = new Set(parseUnifiedDiff(input.diff).map((file) => file.path));
    const outside = repairFiles.map((file) => file.path).filter((path) => !prFiles.has(path));
    if (outside.length > 0) stop(`repair touches files outside the PR: ${outside.join(", ")}`);

    // 5. Tests must pass.
    const test = parseCommand(settings.testCommand);
    const tested = await run(test.command, test.args, { cwd: worktree, timeoutMs: settings.commandTimeoutMs });
    if (tested.timedOut) stop("tests timed out after the repair");
    if (tested.code !== 0) {
      const line = findFailureLine(`${tested.stdout}\n${tested.stderr}`);
      stop(`tests still fail after the repair${line ? `: ${line}` : ""}`);
    }

    // 6. Commit, push, and wait for the SonarQube Cloud gate on the branch.
    const touched = repairFiles.map((file) => file.path).join(", ");
    const commit = await git(
      [
        "-c", `user.name=${settings.gitUserName}`, "-c", `user.email=${settings.gitUserEmail}`,
        "commit", "-q", "-m", `Tirion repair for PR #${pr}`, "-m", tirionAnswer ? clip(tirionAnswer, 500) : "Repaired by Tirion via Slop Desk.",
      ],
      GIT_TIMEOUT_MS,
      worktree,
    );
    if (commit.code !== 0) stop(`could not commit the repair: ${firstLine(commit.stderr || commit.stdout)}`);

    if (!settings.push) stop(`repair passes the tests (${touched}) but push is off, so SonarQube cannot check ${branch}`);
    const pushed = await git(["push", "--force", settings.remote, `HEAD:refs/heads/${branch}`], GIT_TIMEOUT_MS, worktree);
    if (pushed.code !== 0) stop(`could not push ${branch}: ${firstLine(pushed.stderr || pushed.stdout)}`);

    log(`salvager: PR #${pr}: waiting for SonarQube on ${branch}`);
    let gate;
    try {
      gate = await deps.sonar.waitForGate({ branch });
    } catch (error) {
      stop(`SonarQube check failed on ${branch}: ${(error as Error).message}`);
    }
    if (!gate) stop(`no SonarQube result for ${branch}`);
    if (gate.status !== "passed") {
      const failing = gate.conditions.filter((c) => /^(ERROR|FAIL|WARN)$/i.test(c.status)).map(describeCondition).join("; ");
      stop(`SonarQube quality gate failed on ${branch}${failing ? `: ${failing}` : ""}`);
    }

    evidence.push(
      `salvaged by Tirion on ${branch}: ${tirionAnswer ? clip(firstLine(tirionAnswer), 200) : `${repairLines}-line repair`} (${touched}); tests pass; SonarQube quality gate passed`,
    );
    log(`salvager: PR #${pr}: salvaged on ${branch}`);
    return {
      verdict: {
        ...input.verdict,
        verdict: "salvageable",
        testsPass: true,
        sonarGate: "passed",
        salvageBranch: branch,
        evidence: [...input.verdict.evidence, ...evidence],
      },
      attempted: true,
      salvaged: true,
      assessment,
      repairDiff,
      ...(tirionAnswer !== undefined ? { tirionAnswer } : {}),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    const reason = error instanceof SalvageStop ? error.message : `unexpected error: ${(error as Error).message}`;
    log(`salvager: PR #${pr}: not salvaged (${reason})`);
    const verdict: Verdict = {
      ...input.verdict,
      verdict: "salvageable",
      evidence: [...input.verdict.evidence, `salvage failed: ${reason}`],
    };
    delete verdict.salvageBranch;
    return {
      verdict,
      attempted: true,
      salvaged: false,
      assessment,
      ...(repairDiff !== undefined ? { repairDiff } : {}),
      ...(tirionAnswer !== undefined ? { tirionAnswer } : {}),
      durationMs: Date.now() - started,
    };
  } finally {
    if (created && !settings.keepWorktree) {
      await git(["worktree", "remove", "--force", worktree]);
    }
  }
}
