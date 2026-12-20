// Shared types for all Slop Desk agents.
// Write this file together on Day 1 so every agent passes the same shape.

export type VerdictKind = "slop" | "salvageable" | "good" | "duplicate" | "needs_human";

/** One verdict per pull request. Saved as verdicts/<pr>.json */
export type Verdict = {
  pr: number;
  verdict: VerdictKind;
  duplicateOf?: number;
  testsPass?: boolean;
  testsWeakened?: boolean;
  sonarGate?: "passed" | "failed";
  issueMatch?: "yes" | "partial" | "no";
  evidence: string[];
  salvageBranch?: string;
};

/** One open SonarQube issue on the PR branch. */
export type SonarIssue = {
  key: string;
  rule: string;
  severity: string;
  type: string;
  message: string;
  component: string;
  line?: number;
};

/** A pull request picked up by intake (Person 1) and passed down the pipeline. */
export type PrJob = {
  pr: number;
  repo?: string;
  title?: string;
  author?: string;
  headRef?: string;
  headSha?: string;
  baseRef?: string;
  issue?: number;
};
