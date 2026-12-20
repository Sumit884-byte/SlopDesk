// Test helper (Person 2): builds the real `git diff` of every fixture PR against fixtures/base-repo,
// so cheatCheck and issueMatch are tested on the same format GitHub serves for a PR.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LinkedIssue } from "../../src/tools/issueMatch.ts";

export type FixtureMeta = {
  pr: number;
  category: string;
  title: string;
  body: string;
  branch: string;
  issue?: LinkedIssue;
  delete?: string[];
};

export type FixturePr = { key: string; meta: FixtureMeta; diff: string };

const ROOT = join(import.meta.dirname, "..", "..");
const BASE = join(ROOT, "fixtures", "base-repo");
const PRS = join(ROOT, "fixtures", "prs");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

let cache: FixturePr[] | null = null;

/** All fixture PRs with their diffs. Built once per test process. */
export function loadFixturePrs(): FixturePr[] {
  if (cache) return cache;
  const dir = mkdtempSync(join(tmpdir(), "slop-desk-fixtures-"));
  try {
    cpSync(BASE, dir, { recursive: true });
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "base"]);

    const out: FixturePr[] = [];
    for (const key of readdirSync(PRS).filter((name) => /^pr-\d+$/.test(name)).sort()) {
      const meta = JSON.parse(readFileSync(join(PRS, key, "meta.json"), "utf8")) as FixtureMeta;
      const files = join(PRS, key, "files");
      if (existsSync(files)) cpSync(files, dir, { recursive: true });
      for (const path of meta.delete ?? []) rmSync(join(dir, path), { force: true });
      git(dir, ["add", "-A"]);
      const diff = git(dir, ["diff", "--cached", "main"]);
      git(dir, ["reset", "-q", "--hard", "main"]);
      git(dir, ["clean", "-qfd"]);
      out.push({ key, meta, diff });
    }
    cache = out;
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
