// dedup (Person 1): finds PRs that make the same change as an earlier PR.
//
// Two PRs are duplicates when they touch (nearly) the same files AND their changed lines are
// mostly the same. Changed lines are compared as 3-token shingles per file, so renamed
// variables, reflowed lines or an extra comment do not hide a copy, while two different
// changes to the same file stay apart.
//
// Tuned on fixtures/prs: the four real pairs score 0.64–0.89, the closest unrelated pair that
// touches the same files scores 0.44.

import { parseUnifiedDiff, type FileDiff } from "../tools/diff.ts";
import type { Verdict } from "../types.ts";

/** What dedup keeps about a PR so later PRs can be compared with it. JSON-safe (saved in the ledger). */
export type DedupFingerprint = {
  pr: number;
  files: string[];
  shingles: string[];
};

export type DedupMatch = {
  pr: number;
  fileSimilarity: number;
  changeSimilarity: number;
};

export type DedupOptions = {
  /** Smallest Jaccard similarity of the changed file sets. */
  minFileSimilarity: number;
  /** Smallest Jaccard similarity of the change shingles. */
  minChangeSimilarity: number;
};

export const defaultDedupOptions: DedupOptions = {
  minFileSimilarity: 0.8,
  minChangeSimilarity: 0.55,
};

const SHINGLE = 3;
const TOKEN = /[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|[^\s\w]/g;

function tokens(text: string): string[] {
  return text.match(TOKEN) ?? [];
}

/** Fingerprint of a PR from its unified diff. */
export function fingerprint(pr: number, diffOrFiles: string | FileDiff[]): DedupFingerprint {
  const files = typeof diffOrFiles === "string" ? parseUnifiedDiff(diffOrFiles) : diffOrFiles;
  const paths = new Set<string>();
  const shingles = new Set<string>();
  for (const file of files) {
    paths.add(file.path);
    if (file.status === "deleted") shingles.add(`${file.path}|<deleted>`);
    for (const hunk of file.hunks) {
      const run: string[] = [];
      for (const line of hunk.lines) {
        if (line.kind === "ctx") continue;
        const sign = line.kind === "add" ? "+" : "-";
        for (const token of tokens(line.text)) run.push(`${sign}${token}`);
      }
      if (run.length > 0 && run.length < SHINGLE) shingles.add(`${file.path}|${run.join(" ")}`);
      for (let index = 0; index + SHINGLE <= run.length; index += 1) {
        shingles.add(`${file.path}|${run.slice(index, index + SHINGLE).join(" ")}`);
      }
    }
  }
  const byText = (a: string, b: string): number => a.localeCompare(b);
  return { pr, files: [...paths].sort(byText), shingles: [...shingles].sort(byText) };
}

/** Jaccard similarity of two sets; two empty sets are not similar (0). */
export function jaccard(a: Iterable<string>, b: Iterable<string>): number {
  const left = new Set(a);
  const right = new Set(b);
  if (left.size === 0 && right.size === 0) return 0;
  let shared = 0;
  for (const item of left) if (right.has(item)) shared += 1;
  return shared / (left.size + right.size - shared);
}

export function compareFingerprints(a: DedupFingerprint, b: DedupFingerprint): DedupMatch {
  return {
    pr: b.pr,
    fileSimilarity: jaccard(a.files, b.files),
    changeSimilarity: jaccard(a.shingles, b.shingles),
  };
}

/**
 * The earlier PR this one duplicates, or null. Only PRs with a lower number count as
 * "earlier", so the first PR of a pair is always triaged normally. Best match wins.
 */
export function findDuplicate(
  current: DedupFingerprint,
  earlier: Iterable<DedupFingerprint>,
  options: DedupOptions = defaultDedupOptions,
): DedupMatch | null {
  let best: DedupMatch | null = null;
  for (const other of earlier) {
    if (other.pr >= current.pr || other.shingles.length === 0) continue;
    const match = compareFingerprints(current, other);
    if (match.fileSimilarity < options.minFileSimilarity) continue;
    if (match.changeSimilarity < options.minChangeSimilarity) continue;
    if (
      best === null ||
      match.changeSimilarity > best.changeSimilarity ||
      (match.changeSimilarity === best.changeSimilarity && match.pr < best.pr)
    ) {
      best = match;
    }
  }
  return best;
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

export type DedupInput = {
  verdict: Verdict;
  diff: string;
  /** Fingerprints of the PRs seen before (the ledger keeps them). */
  earlier: Iterable<DedupFingerprint>;
  /** Original PR of each known duplicate, so a copy of a copy points at the original. */
  duplicateOf?: (pr: number) => number | undefined;
  options?: DedupOptions;
};

export type DedupResult = {
  verdict: Verdict;
  fingerprint: DedupFingerprint;
  match: DedupMatch | null;
};

/** The pipeline step: returns a new verdict (duplicate or unchanged) and this PR's fingerprint. */
export function dedup(input: DedupInput): DedupResult {
  const own = fingerprint(input.verdict.pr, input.diff);
  const match = findDuplicate(own, input.earlier, input.options);
  const verdict: Verdict = { ...input.verdict, evidence: [...input.verdict.evidence] };
  if (match) {
    const original = input.duplicateOf?.(match.pr) ?? match.pr;
    verdict.verdict = "duplicate";
    verdict.duplicateOf = original;
    verdict.evidence.push(
      `duplicate of #${original}: ${percent(match.fileSimilarity)} same files, ${percent(match.changeSimilarity)} same changes` +
        (original !== match.pr ? ` (via #${match.pr})` : ""),
    );
  }
  return { verdict, fingerprint: own, match };
}
