// index (Person 1): starts the night shift.
//
// Usage:
//   node src/index.ts [--hours 6] [--every 5] [--once] [--dry-run] [--no-report]
//                     [--ledger state/ledger.json] [--store state/omega/runs.json]
//
// Every --every minutes: intake finds new PRs on the fork, and each one runs through the Omega
// workflow (src/workflow.ts), oldest first. PRs that were cut off by a crash or `kill -9` are
// resumed first, from their last checkpoint. After --hours, or on Ctrl-C (finishes the PR in
// progress; a second Ctrl-C stops at once), the morning report and the score are written.
//
// Log: runs/<date>/night.log. Failures for "What went wrong": runs/<date>/notes.txt.

import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, readDotEnv, type Config } from "./config.ts";
import { intake } from "./agents/intake.ts";
import { reportDate } from "./agents/reporter.ts";
import { salvagePr, salvagerSettingsFromConfig } from "./agents/salvager.ts";
import { runCommand, verifyPr, type CommandRunner } from "./agents/verifier.ts";
import { Ledger } from "./ledger.ts";
import { GitHubClient, loadFixtureIssues, type GitHubReader } from "./tools/github.ts";
import { SonarClient } from "./tools/sonar.ts";
import { buildPrWorkflow, createOmegaRuntime, runPr, type OmegaRuntime, type PipelineDeps, type RunPrOutcome } from "./workflow.ts";

export type NightShiftOptions = {
  hours: number;
  everyMinutes: number;
  once: boolean;
  maxAttempts: number;
};

export type NightShiftDeps = {
  github: Pick<GitHubReader, "listOpenPulls" | "getPull">;
  pipeline: PipelineDeps;
  runtime: OmegaRuntime;
  baseBranch?: string;
  repo?: string;
  /** Called before each tick (fetch the base branch, ...). */
  beforeTick?: () => Promise<void>;
  note?: (line: string) => void;
  log: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number, stop: () => boolean) => Promise<void>;
  /** True once a stop was requested. */
  stopping?: () => boolean;
};

export type NightShiftSummary = {
  ticks: number;
  outcomes: RunPrOutcome[];
  resumed: number[];
  stoppedBy: "deadline" | "signal" | "once";
};

async function defaultSleep(ms: number, stop: () => boolean): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end && !stop()) {
    await new Promise((done) => setTimeout(done, Math.min(1000, end - Date.now())));
  }
}

/** The night shift loop. Returns when the deadline passes, a stop is requested, or after one tick with `once`. */
export async function runNightShift(options: NightShiftOptions, deps: NightShiftDeps): Promise<NightShiftSummary> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const stopping = deps.stopping ?? (() => false);
  const note = deps.note ?? (() => {});
  const { ledger } = deps.pipeline;
  const workflow = buildPrWorkflow(deps.pipeline);
  const deadline = now() + options.hours * 3_600_000;
  const outcomes: RunPrOutcome[] = [];
  const resumed: number[] = [];

  const record = (outcome: RunPrOutcome): void => {
    outcomes.push(outcome);
    if (outcome.status === "failed") note(`PR #${outcome.pr}: run failed, will retry: ${outcome.error ?? "unknown error"}`);
    if (outcome.status === "gave_up") note(`PR #${outcome.pr}: gave up after ${options.maxAttempts} attempts: ${outcome.error ?? "unknown error"}`);
  };

  const counts = ledger.summary();
  deps.log(
    `night shift started: ${options.once ? "one tick" : `${options.hours} h, every ${options.everyMinutes} min`}; ledger has ${counts.done} done, ${counts.running} interrupted, ${counts.failed} failed`,
  );

  // 1. Finish what a crash cut off.
  for (const entry of ledger.interrupted()) {
    if (stopping()) break;
    let body = "";
    try {
      body = (await deps.github.getPull(entry.pr)).body;
    } catch (error) {
      deps.log(`PR #${entry.pr}: could not re-read the PR body: ${(error as Error).message}`);
    }
    deps.log(`PR #${entry.pr}: was interrupted after ${entry.step ?? "start"}; resuming`);
    resumed.push(entry.pr);
    record(await runPr(entry.job, body, deps.pipeline, deps.runtime, workflow, options.maxAttempts));
  }

  // 2. Regular ticks.
  let ticks = 0;
  let stoppedBy: NightShiftSummary["stoppedBy"] = options.once ? "once" : "deadline";
  while (!stopping()) {
    ticks += 1;
    try {
      await deps.beforeTick?.();
      const intakeOptions: Parameters<typeof intake>[2] = { maxAttempts: options.maxAttempts };
      if (deps.baseBranch) intakeOptions.baseBranch = deps.baseBranch;
      if (deps.repo) intakeOptions.repo = deps.repo;
      const found = await intake(deps.github, ledger, intakeOptions);
      const totals = ledger.summary();
      deps.log(`tick ${ticks}: ${found.jobs.length} PR(s) to triage; done ${totals.done}, failed ${totals.failed}`);
      for (const job of found.jobs) {
        if (stopping() || (!options.once && now() >= deadline)) break;
        record(await runPr(job, found.bodies.get(job.pr) ?? "", deps.pipeline, deps.runtime, workflow, options.maxAttempts));
      }
    } catch (error) {
      const message = (error as Error).message;
      deps.log(`tick ${ticks} failed: ${message}`);
      note(`tick ${ticks} failed: ${message}`);
    }
    if (options.once) break;
    if (now() >= deadline) break;
    await sleep(Math.min(options.everyMinutes * 60_000, Math.max(0, deadline - now())), stopping);
    if (now() >= deadline) break;
  }
  if (stopping()) stoppedBy = "signal";

  const totals = ledger.summary();
  deps.log(`night shift ended (${stoppedBy}): ${ticks} tick(s), ${outcomes.length} PR run(s), ${totals.done} done, ${totals.failed} failed, ${resumed.length} resumed`);
  return { ticks, outcomes, resumed, stoppedBy };
}

// ---------------------------------------------------------------------------------------------
// CLI

type CliArgs = {
  hours: number;
  every: number;
  once: boolean;
  dryRun: boolean;
  report: boolean;
  ledger: string;
  store: string;
  maxAttempts: number;
};

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    hours: 6,
    every: 5,
    once: false,
    dryRun: false,
    report: true,
    ledger: "state/ledger.json",
    store: "state/omega/runs.json",
    maxAttempts: 3,
  };
  const number = (flag: string, raw: string | undefined, min: number): number => {
    const value = Number(raw);
    if (raw === undefined || !Number.isFinite(value) || value < min) throw new Error(`${flag} needs a number >= ${min}`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = (): string | undefined => argv[++index];
    if (flag === "--hours") args.hours = number(flag, next(), 0);
    else if (flag === "--every") args.every = number(flag, next(), 0);
    else if (flag === "--max-attempts") args.maxAttempts = number(flag, next(), 1);
    else if (flag === "--once") args.once = true;
    else if (flag === "--dry-run") args.dryRun = true;
    else if (flag === "--no-report") args.report = false;
    else if (flag === "--ledger") args.ledger = next() ?? args.ledger;
    else if (flag === "--store") args.store = next() ?? args.store;
    else throw new Error(`Unknown option ${String(flag)}`);
  }
  return args;
}

async function ensureRepo(config: Config, run: CommandRunner, log: (line: string) => void): Promise<void> {
  const dir = config.prRepoDir;
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(dirname(resolve(dir)), { recursive: true });
    log(`cloning ${config.githubRepo} into ${dir}`);
    const clone = await run("git", ["clone", "--quiet", `https://github.com/${config.githubRepo}.git`, dir], {
      cwd: ".",
      timeoutMs: 5 * 60_000,
    });
    if (clone.code !== 0) throw new Error(`git clone failed: ${(clone.stderr || clone.stdout).trim()}`);
  }
  mkdirSync(config.workDir, { recursive: true });
}

async function main(argv: string[]): Promise<void> {
  readDotEnv(".env");
  const args = parseArgs(argv);
  if (args.dryRun) process.env.SALVAGE_PUSH = "false";
  const loaded = loadConfig();
  // The verifier and salvager run `git -C <dir>` with that same dir as cwd: paths must be absolute.
  const config: Config = { ...loaded, prRepoDir: resolve(loaded.prRepoDir), workDir: resolve(loaded.workDir) };

  const date = reportDate(new Date(), config.reportTimezone);
  const runDir = join("runs", date);
  mkdirSync(runDir, { recursive: true });
  const logPath = join(runDir, "night.log");
  const notesPath = join(runDir, "notes.txt");
  const log = (line: string): void => {
    // One log line per call: control characters (CR/LF from PR titles, git output) are escaped.
    const safe = line.replace(/[\u0000-\u001f\u007f]/g, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
    const stamped = `${new Date().toISOString()} ${safe}`;
    console.log(stamped);
    appendFileSync(logPath, `${stamped}\n`, "utf8");
  };
  const note = (line: string): void => appendFileSync(notesPath, `- ${line}\n`, "utf8");

  let stopRequested = false;
  const onSignal = (signal: string): void => {
    if (stopRequested) {
      log(`${signal} again: stopping now`);
      process.exit(130);
    }
    stopRequested = true;
    log(`${signal}: finishing the PR in progress, then stopping (press again to stop now)`);
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  log(`pid ${process.pid}; ledger ${args.ledger}; Omega store ${args.store}${args.dryRun ? "; dry run (no push)" : ""}`);
  await ensureRepo(config, runCommand, log);

  const github = new GitHubClient({ token: config.githubToken, repo: config.githubRepo, baseBranch: config.githubBaseBranch });
  const sonar = new SonarClient({
    token: config.sonarToken,
    projectKey: config.sonarTargetProjectKey,
    hostUrl: config.sonarHostUrl,
    pollMs: config.sonarPollMs,
    timeoutMs: config.sonarTimeoutMs,
  });
  const ledger = Ledger.open(args.ledger);
  const salvageSettings = salvagerSettingsFromConfig(config);

  const pipeline: PipelineDeps = {
    github,
    ledger,
    verdictsDir: config.verdictsDir,
    fixtureIssues: loadFixtureIssues("fixtures/prs"),
    log,
    verify: (job) =>
      verifyPr(job, {
        sonar,
        settings: {
          repoDir: config.prRepoDir,
          workRoot: config.workDir,
          installCommand: config.installCommand,
          testCommand: config.testCommand,
          commandTimeoutMs: config.commandTimeoutMs,
          sonarTimeoutMs: config.sonarTimeoutMs,
        },
        log,
      }),
    salvage: (input) => salvagePr(input, { sonar, settings: salvageSettings, log }),
  };

  const summary = await runNightShift(
    { hours: args.hours, everyMinutes: args.every, once: args.once, maxAttempts: args.maxAttempts },
    {
      github,
      pipeline,
      runtime: createOmegaRuntime(args.store),
      baseBranch: config.githubBaseBranch,
      repo: config.githubRepo,
      beforeTick: async () => {
        const fetch = await runCommand("git", ["-C", config.prRepoDir, "fetch", "--quiet", "origin", config.githubBaseBranch], {
          cwd: config.prRepoDir,
          timeoutMs: 2 * 60_000,
        });
        if (fetch.code !== 0) log(`git fetch ${config.githubBaseBranch} failed: ${(fetch.stderr || fetch.stdout).trim()}`);
      },
      note,
      log,
      stopping: () => stopRequested,
    },
  );

  if (args.report && summary.outcomes.length + ledger.summary().done > 0) {
    for (const [label, script, extra] of [
      ["morning report", "src/agents/reporter.ts", existsSync(notesPath) ? ["--notes", notesPath] : []],
      ["score", "scripts/score.ts", []],
    ] as const) {
      const result = await runCommand(process.execPath, [script, ...extra], { cwd: ".", timeoutMs: 2 * 60_000 });
      log(`${label}: ${(result.stdout || result.stderr).trim().split(/\r?\n/).slice(-1)[0] ?? ""}`);
    }
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });
}
