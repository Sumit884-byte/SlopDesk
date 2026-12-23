// workflow (Person 1): the Slop Desk pipeline as an Omega workflow.
//
//   fetch ──► dedup ──► verify ──► cheatCheck ──► salvage ──► save
//
// Each PR runs as its own Omega thread ("pr-<n>") whose checkpoints are saved to a file store
// (state/omega/runs.json). When the process dies mid-PR (scripts/pull-the-plug.sh), the next
// start calls runWorkflow on the same thread and Omega continues from the last finished step:
// finished steps are not run again. Every step is also idempotent, so the one that was cut
// off can safely run twice.
//
// The step functions are plain async functions (exported for tests); the Omega tools only
// unwrap the previous step's result, call the step, save a ledger checkpoint and return the
// new state.

import { mkdirSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  createOmega,
  createWorkflowCheckpointer,
  defineTool,
  defineWorkflow,
  FileWorkflowRunStore,
  toolStep,
  type OmegaApp,
  type OmegaWorkflow,
} from "@future-agi/omega-core";
import { dedup } from "./agents/dedup.ts";
import { cheatCheck } from "./agents/cheatCheck.ts";
import type { SalvageInput, SalvageResult } from "./agents/salvager.ts";
import { toVerdict, type VerifyResult } from "./agents/verifier.ts";
import type { Ledger } from "./ledger.ts";
import { resolveIssue, type GitHubReader } from "./tools/github.ts";
import type { LinkedIssue } from "./tools/issueMatch.ts";
import type { PrJob, SonarIssue, Verdict } from "./types.ts";

export const STEPS = ["fetch", "dedup", "verify", "cheatCheck", "salvage", "save"] as const;
export type StepName = (typeof STEPS)[number];

/** Everything one PR carries from step to step. JSON only: Omega checkpoints it. */
export type PrState = {
  job: PrJob;
  body: string;
  diff?: string;
  issue?: LinkedIssue | null;
  verdict: Verdict;
  testOutputTail?: string;
  sonarIssues?: SonarIssue[];
};

export type PipelineDeps = {
  github: Pick<GitHubReader, "getDiff" | "getIssue">;
  ledger: Ledger;
  /** Person 3's verifyPr, already given its SonarQube client and settings. */
  verify: (job: PrJob) => Promise<VerifyResult>;
  /** Person 2's salvagePr, already given its SonarQube client and settings. */
  salvage: (input: SalvageInput) => Promise<SalvageResult>;
  verdictsDir: string;
  /** Issue text for "Fixes #N" when GitHub does not have issue #N (fixture issues). */
  fixtureIssues?: Map<number, LinkedIssue>;
  log?: (line: string) => void;
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** verdicts/pr-07.json */
export function verdictPath(dir: string, pr: number): string {
  return join(dir, `pr-${String(pr).padStart(2, "0")}.json`);
}

export function writeVerdictFile(dir: string, verdict: Verdict): string {
  const path = verdictPath(dir, verdict.pr);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(verdict, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
  return path;
}

function shortVerdict(verdict: Verdict): string {
  const parts: string[] = [verdict.verdict];
  if (verdict.duplicateOf !== undefined) parts.push(`of #${verdict.duplicateOf}`);
  if (verdict.testsPass !== undefined) parts.push(`tests=${verdict.testsPass ? "pass" : "fail"}`);
  if (verdict.sonarGate !== undefined) parts.push(`sonar=${verdict.sonarGate}`);
  if (verdict.testsWeakened) parts.push("testsWeakened");
  if (verdict.issueMatch !== undefined) parts.push(`issue=${verdict.issueMatch}`);
  if (verdict.salvageBranch) parts.push(`branch=${verdict.salvageBranch}`);
  return parts.join(" ");
}

// ---------------------------------------------------------------------------------------------
// Steps

export async function fetchStep(state: PrState, deps: PipelineDeps): Promise<PrState> {
  const pr = state.job.pr;
  const diff = await deps.github.getDiff(pr);
  let issue: LinkedIssue | null = null;
  if (state.job.issue !== undefined) {
    issue = await resolveIssue(deps.github, state.job.issue, deps.fixtureIssues);
  }
  const verdict = clone(state.verdict);
  if (state.job.issue !== undefined && !issue) verdict.evidence.push(`linked issue #${state.job.issue} not found`);
  return { ...state, diff, issue, verdict };
}

export async function dedupStep(state: PrState, deps: PipelineDeps): Promise<PrState> {
  const pr = state.job.pr;
  const result = dedup({
    verdict: state.verdict,
    diff: state.diff ?? "",
    earlier: deps.ledger.fingerprints(pr),
    duplicateOf: (other) => deps.ledger.duplicateOf(other),
  });
  deps.ledger.setFingerprint(pr, result.fingerprint);
  return { ...state, verdict: result.verdict };
}

export async function verifyStep(state: PrState, deps: PipelineDeps): Promise<PrState> {
  if (state.verdict.verdict === "duplicate") return state;
  const result = await deps.verify(state.job);
  const fromVerifier = toVerdict(result);
  const verdict: Verdict = {
    ...state.verdict,
    ...fromVerifier,
    evidence: [...state.verdict.evidence, ...fromVerifier.evidence],
  };
  return { ...state, verdict, testOutputTail: result.testOutputTail, sonarIssues: result.issues };
}

export async function cheatCheckStep(state: PrState): Promise<PrState> {
  const input: Parameters<typeof cheatCheck>[0] = {
    verdict: state.verdict,
    diff: state.diff ?? "",
    body: state.body,
    issue: state.issue ?? null,
  };
  if (state.job.title !== undefined) input.title = state.job.title;
  const { verdict } = cheatCheck(input);
  return { ...state, verdict };
}

export async function salvageStep(state: PrState, deps: PipelineDeps): Promise<PrState> {
  if (state.verdict.verdict === "duplicate") return state;
  const input: SalvageInput = {
    job: state.job,
    verdict: state.verdict,
    diff: state.diff ?? "",
    body: state.body,
    issue: state.issue ?? null,
  };
  if (state.testOutputTail !== undefined) input.testOutputTail = state.testOutputTail;
  if (state.sonarIssues !== undefined) input.sonarIssues = state.sonarIssues;
  const result = await deps.salvage(input);
  return { ...state, verdict: result.verdict };
}

export async function saveStep(state: PrState, deps: PipelineDeps): Promise<PrState> {
  const path = writeVerdictFile(deps.verdictsDir, state.verdict);
  deps.ledger.finish(state.job.pr, state.verdict);
  deps.log?.(`PR #${state.job.pr}: verdict saved to ${path}`);
  return state;
}

const STEP_FUNCTIONS: Record<StepName, (state: PrState, deps: PipelineDeps) => Promise<PrState>> = {
  fetch: fetchStep,
  dedup: dedupStep,
  verify: verifyStep,
  cheatCheck: (state) => cheatCheckStep(state),
  salvage: salvageStep,
  save: saveStep,
};

/** Omega hands a tool step the previous tool's result envelope ({ ok, content, ... }). */
export function unwrapStepInput(input: unknown): PrState {
  let value = input as Record<string, unknown>;
  if (value && typeof value === "object" && "content" in value && "ok" in value) {
    value = value.content as Record<string, unknown>;
  }
  if (!value || typeof value !== "object" || !("job" in value) || !("verdict" in value)) {
    throw new Error("workflow step got no PR state");
  }
  const { callId: _callId, ...state } = value;
  return state as unknown as PrState;
}

// ---------------------------------------------------------------------------------------------
// Omega

/** The pipeline as an Omega workflow. The tools close over `deps`. */
export function buildPrWorkflow(deps: PipelineDeps): OmegaWorkflow {
  const steps = STEPS.map((name) =>
    toolStep(
      name,
      defineTool({
        name: `slopdesk_${name}`,
        description: `Slop Desk pipeline step: ${name}`,
        inputSchema: { type: "object" },
        mutating: name === "verify" || name === "salvage" || name === "save",
        execute: async (input) => {
          const state = unwrapStepInput(input);
          const next = clone(await STEP_FUNCTIONS[name](state, deps));
          if (name !== "save") deps.ledger.checkpoint(next.job.pr, name, next.verdict);
          deps.log?.(`PR #${next.job.pr}: ${name} done (${shortVerdict(next.verdict)})`);
          return next as unknown as Record<string, never>;
        },
      }),
      { label: name },
    ),
  );
  return defineWorkflow({
    name: "slop-desk-pr",
    description: "Triage one pull request: fetch, dedup, verify, cheatCheck, salvage, save.",
    version: "1",
    steps,
  });
}

export type OmegaRuntime = {
  app: OmegaApp;
  checkpointer: ReturnType<typeof createWorkflowCheckpointer>;
  storePath: string;
};

/**
 * The Omega app and its durable checkpoint store. OMEGA_HOME (Omega's key file) defaults to
 * the folder of the store, so the night shift never writes outside the repo.
 */
export function createOmegaRuntime(storePath = "state/omega/runs.json"): OmegaRuntime {
  const absolute = resolve(storePath);
  if (!process.env.OMEGA_HOME) process.env.OMEGA_HOME = dirname(absolute);
  mkdirSync(dirname(absolute), { recursive: true });
  const app = createOmega({});
  const checkpointer = createWorkflowCheckpointer({ store: new FileWorkflowRunStore(absolute), durability: "sync" });
  return { app, checkpointer, storePath: absolute };
}

export type RunPrOutcome = {
  pr: number;
  status: "done" | "failed" | "gave_up";
  verdict?: Verdict;
  resumedAfter?: string;
  error?: string;
};

/** Thread id of a PR's workflow. Same id after a restart, so Omega resumes it. */
export function threadId(pr: number): string {
  return `pr-${pr}`;
}

/**
 * Run (or resume) the workflow for one PR. Never throws for a failing PR: it is marked failed
 * in the ledger and retried on a later tick, up to `maxAttempts`; then it gets a needs_human
 * verdict so the morning report lists it.
 */
export async function runPr(
  job: PrJob,
  body: string,
  deps: PipelineDeps,
  runtime: OmegaRuntime,
  workflow: OmegaWorkflow = buildPrWorkflow(deps),
  maxAttempts = 3,
): Promise<RunPrOutcome> {
  const log = deps.log ?? (() => {});
  const before = deps.ledger.get(job.pr);
  const resumedAfter = before?.status === "running" ? before.step : undefined;
  const entry = deps.ledger.start(job);
  if (before?.status === "running") {
    log(`PR #${job.pr}: resuming after ${resumedAfter ?? "start"} (attempt ${entry.attempts}); finished steps are not repeated`);
  } else {
    log(`PR #${job.pr}: start "${job.title ?? ""}"${entry.attempts > 1 ? ` (attempt ${entry.attempts})` : ""}`);
  }

  const input: PrState = { job, body, verdict: { pr: job.pr, verdict: "good", evidence: [] } };
  let error = "";
  try {
    const output = await runtime.app.runWorkflow(workflow, clone(input) as never, {
      threadId: threadId(job.pr),
      checkpointer: runtime.checkpointer,
    });
    if (output.status === "succeeded") {
      const finished = deps.ledger.get(job.pr);
      const outcome: RunPrOutcome = { pr: job.pr, status: "done" };
      if (finished?.verdict) outcome.verdict = finished.verdict;
      if (resumedAfter !== undefined) outcome.resumedAfter = resumedAfter;
      return outcome;
    }
    const out = output.output as { error?: unknown } | undefined;
    error = typeof out?.error === "string" ? out.error : `workflow ${output.status}`;
  } catch (thrown) {
    error = (thrown as Error).message;
  }

  log(`PR #${job.pr}: failed: ${error}`);
  deps.ledger.fail(job.pr, error);
  if (entry.attempts >= maxAttempts) {
    const verdict: Verdict = {
      pr: job.pr,
      verdict: "needs_human",
      evidence: [`night shift gave up after ${entry.attempts} attempts: ${error}`],
    };
    writeVerdictFile(deps.verdictsDir, verdict);
    deps.ledger.finish(job.pr, verdict);
    return { pr: job.pr, status: "gave_up", verdict, error };
  }
  return { pr: job.pr, status: "failed", error };
}
