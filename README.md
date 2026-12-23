# Slop Desk

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=Sumit884-byte_SlopDesk&metric=alert_status)](https://sonarcloud.io/project/overview?id=Sumit884-byte_SlopDesk)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=Sumit884-byte_SlopDesk&metric=coverage)](https://sonarcloud.io/project/overview?id=Sumit884-byte_SlopDesk)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **A night shift of agents that triages AI-written pull requests while you sleep.**
> Omega runs the agents, SonarQube Cloud gates every verdict, and Tirion repairs the PRs
> that are one fix away. In the morning you get a sorted inbox and an honest report.

Night Shift hackathon project (WeMakeDevs, Sonar, Future AGI). Overnight agents triage incoming
pull requests for a repo, so the maintainer wakes up to a sorted inbox instead of a pile of
AI-written PRs.

Built with **Tirion** (Sonar's coding agent), run on **Omega** (Future AGI), gated by
**SonarQube Cloud**. All agents work only on our own fork.

## Demo and results

- **Dashboard:** https://sumit884-byte.github.io/SlopDesk/dashboard/ (reads `verdicts/` and `runs/` straight from the repo)
- Demo video (2:52): https://youtu.be/tsuUm_lD0IE
- Live run on the fork [Sumit884-byte/calc-kit](https://github.com/Sumit884-byte/calc-kit), 23 Dec 2026:
  [run log](runs/2026-12-23/night.log), [morning report](runs/morning-report.md),
  [score](runs/score.json), one verdict per PR in [`verdicts/`](verdicts/).
- 39 of 40 verdicts match the answer key. The miss is PR #32: SonarQube passed it, and the
  answer key expects the gate to fail.
- Tirion salvaged all 4 near-miss PRs (#37 to #40) on `salvage/pr-<n>` branches; each
  repair passed the tests and the SonarQube gate.
- Two real resumes after the process was killed: PR #12 after `dedup`, PR #39 after `cheatCheck`.
- What fell short: the unattended run was far shorter than the 6 hours the hackathon asks for
  (the final run log covers about 26 minutes), because setup took most of the night.

## At a glance

| | |
| :--- | :--- |
| PRs triaged in the live run | 40, replayed onto [calc-kit](https://github.com/Sumit884-byte/calc-kit) |
| Verdicts that match the answer key | **39 / 40** (97.5%) |
| Near-miss PRs repaired by Tirion | **4 / 4**, each re-tested and passed SonarQube |
| Real crash resumes (kill -9) | **2**, no step repeated, one verdict per PR |
| Tests | 166 `node:test` tests, typecheck clean |

## Quick start

```bash
npm install
cp .env.example .env            # set GITHUB_TOKEN, GITHUB_REPO, SONAR_TOKEN, SONAR_PROJECT_KEY
npm run replay -- --once        # open the next fixture PR on your fork (or let it run every 10 min)
npm start -- --hours 6          # the night shift: one Omega workflow per PR, checkpointed
npm run pull-the-plug           # kill -9 mid-PR, restart, check it resumes without repeating a step
npm run score                   # compare verdicts/ with fixtures/answer-key.json
```

Full setup (SonarQube Cloud projects, the fork, Tirion) is in [Setup](#setup).

## Team

| Who | Did |
| :--- | :--- |
| [Soma1111111](https://github.com/Soma1111111) | Person 3, SonarQube: verifier, reporter, SonarQube client, 40 fixture PRs with answer key, replay and score ([#1](https://github.com/Sumit884-byte/SlopDesk/pull/1)) |
| [srushtikaware](https://github.com/srushtikaware) | Windows fix for how the Tirion agents run git ([#3](https://github.com/Sumit884-byte/SlopDesk/pull/3)) |
| [Sumit884-byte](https://github.com/Sumit884-byte) | Person 2, Tirion: salvager, cheatCheck, issueMatch ([#2](https://github.com/Sumit884-byte/SlopDesk/pull/2)); Person 1, Omega: intake, dedup, ledger, workflow, pull-the-plug ([#4](https://github.com/Sumit884-byte/SlopDesk/pull/4)); setup and the live run |

## What it catches

1. **Duplicate PR**: same files changed and a similar diff as another open PR.
2. **Test cheating**: a test was deleted, an assertion removed, `skip` added, or a threshold loosened.
3. **Wrong issue**: the PR says "Fixes #12" but does not touch the code the issue is about.
4. **Broken**: tests fail or the SonarQube quality gate fails on the PR branch.
5. **Fake claims**: the PR claims a speed-up that the benchmark does not show.
6. **Salvageable**: a small, real fix with one problem. Tirion repairs it; the fix is kept only if
   tests and SonarQube pass.

Every night ends with a morning report (`runs/morning-report.md`) and a Discord message.

## Pipeline

```
intake ──► dedup ──► verifier ──► cheatCheck ──► salvager ──► reporter
  P1        P1         P3            P2            P2           P3
```

| Step | Owner | File | What it does |
| :--- | :--- | :--- | :--- |
| intake | P1 | `src/agents/intake.ts` | Finds new PRs on the fork every 5 min. Makes a `PrJob`. |
| dedup | P1 | `src/agents/dedup.ts` | Compares changed files + diffs. Sets `verdict: "duplicate"`. |
| verifier | **P3** | `src/agents/verifier.ts` | Checks out the PR, runs its tests, reads the SonarQube gate + issues. Sets `testsPass` and `sonarGate`. |
| cheatCheck | P2 | `src/agents/cheatCheck.ts` | Finds deleted tests, removed asserts, added `skip`, loosened thresholds. Sets `testsWeakened`. |
| salvager | P2 | `src/agents/salvager.ts` | Sends salvageable PRs to Tirion. Keeps the fix only if tests and SonarQube pass. Sets `salvageBranch`. |
| reporter | **P3** | `src/agents/reporter.ts` | Writes `verdicts/<pr>.json`, `runs/morning-report.md` and the Discord message. |

Work is passed between people only through `src/types.ts` (`Verdict`, `PrJob`, `SonarIssue`) and
the `verdicts/<pr>.json` files:

- P1 → P3: `PrJob` (`pr`, repo, title, branch, linked issue).
- P3 → P2: `sonarGate`, `testsPass`, SonarQube issues (the salvager accepts a fix only when these pass).
- P2 → P3: `salvageBranch`, `testsWeakened`, `issueMatch`; the reporter prints the final report.
- P3 → everyone: `.env.example`, `src/config.ts`, `sonar-project.properties`, `.github/workflows/sonar.yml`.

## Repo layout

```
slop-desk/
├── src/
│   ├── index.ts                  P1  starts the night shift (6 h loop, resume, report) (done)
│   ├── workflow.ts               P1  Omega workflow, one thread per PR  (done)
│   ├── ledger.ts                 P1  checkpoints (state/ledger.json)   (done)
│   ├── types.ts                  shared Verdict / PrJob / SonarIssue
│   ├── config.ts                 P3  reads .env                        (done)
│   ├── agents/
│   │   ├── intake.ts             P1  new PRs → PrJob (done)
│   │   ├── dedup.ts              P1  same files + same changes → duplicate (done)
│   │   ├── salvager.ts           P2  Tirion repair + guards + SonarQube gate (done)
│   │   ├── cheatCheck.ts         P2  weakened tests, issueMatch, claims (done)
│   │   ├── command.ts            P3  command-line parser for the verifier (done)
│   │   ├── verifier.ts           P3  (done)
│   │   └── reporter.ts           P3  (done)
│   ├── tools/
│   │   ├── github.ts             P1  PRs, diffs, issues (+ fixture issues) (done)
│   │   ├── tirion.ts             P2  headless `tirion --prompt` wrapper (done)
│   │   ├── issueMatch.ts         P2  PR diff vs code named in the issue (done)
│   │   ├── diff.ts               P2  unified diff parser (done)
│   │   └── sonar.ts              P3  SonarQube Cloud API client       (done)
├── scripts/
│   ├── replay-prs.ts             P3  opens one fixture PR every 10 min (done)
│   ├── score.ts                  P3  compares verdicts with the answer key (done)
│   ├── generate-fixtures.ts      P3  rebuilds fixtures/ from specs    (done)
│   └── pull-the-plug.sh          P1  kill -9 mid-PR, restart, check resume (done)
├── fixtures/
│   ├── base-repo/                P3  files for the fork's main branch (done)
│   ├── prs/pr-01 .. pr-40/       P3  40 test PRs (done)
│   └── answer-key.json           P3  expected verdict for every PR    (done)
├── verdicts/<pr>.json            all one verdict per PR (created at run time)
├── runs/
│   ├── <date>/night.log          P1  6-hour run log
│   ├── replay.log                P3  replay log
│   ├── morning-report.md         P3  morning report
│   └── score.json                P3  score output
├── tests/
│   ├── verifier.test.ts          P3  (done)
│   ├── reporter.test.ts          P3  (done)
│   ├── sonar.test.ts             P3  (done)
│   ├── config.test.ts            P3  (done)
│   ├── score.test.ts             P3  (done)
│   ├── replay.test.ts            P3  (done)
│   ├── cheatCheck.test.ts        P2  (done)
│   ├── salvager.test.ts          P2  (done, includes a real-git end-to-end test)
│   ├── issueMatch.test.ts        P2  (done)
│   ├── tirion.test.ts            P2  (done)
│   ├── diff.test.ts              P2  (done)
│   └── helpers/fixtureDiffs.ts   P2  real git diffs of all 40 fixtures
├── sonar-project.properties      P3  SonarQube settings for this repo (done)
├── .github/workflows/sonar.yml   P3  scan on every push + PR          (done)
├── .env.example                  P3  all environment values           (done)
├── docs/demo-script.md           P2  demo video plan (done)
└── package.json, tsconfig.json   shared base (Person 1 owns them; edit as needed)
```

## Person 3 — SonarQube work (complete)

### What the verifier does (`src/agents/verifier.ts`)

`verifyPr(job, deps)` runs these steps and never throws for expected failures:

1. `git fetch origin +refs/pull/<n>/head:refs/remotes/origin/pr-<n>` in `PR_REPO_DIR`.
2. `git worktree add --detach state/work/pr-<n> refs/remotes/origin/pr-<n>`.
3. `INSTALL_COMMAND` in the worktree (default `npm install --no-audit --no-fund`).
4. `TEST_COMMAND` in the worktree (default `npm test`), with `COMMAND_TIMEOUT_MS`.
5. Reads the SonarQube Cloud quality gate for the PR (`waitForGate` if tests passed, one quick
   `getGate` if tests already failed), then reads open issues for evidence.
6. Removes the worktree (unless `keepWorktree`).

Verdict rules:

| Situation | `verdict` | `testsPass` | `sonarGate` |
| :--- | :--- | :--- | :--- |
| tests fail or time out | `slop` | `false` | from one `getGate` call |
| install fails or times out (tests do not run) | `needs_human` | not set | from one `getGate` call |
| tests pass, gate `ERROR`/`WARN` | `slop` | `true` | `failed` |
| tests pass, gate `OK` | `good` | `true` | `passed` |
| tests pass, no gate result after `SONAR_TIMEOUT_MS` | `needs_human` | `true` | not set |
| tests pass, SonarQube request error | `needs_human` | `true` | not set |
| checkout or worktree failure | `needs_human` | not set | not set |

`toVerdict(result)` returns the shared `Verdict` fields (`pr`, `verdict`, `testsPass`, `sonarGate`,
`evidence`). `good` here means "passed the checks"; `cheatCheck` and `issueMatch` can still
downgrade it.

### SonarQube client (`src/tools/sonar.ts`)

- `getGate({ pullRequest })` → `/api/qualitygates/project_status`; returns `null` when SonarQube has
  no analysis yet (`404` or `"NONE"`).
- `waitForGate({ pullRequest })` → polls every `SONAR_POLL_MS` until the gate exists or
  `SONAR_TIMEOUT_MS` expires.
- `getIssues({ pullRequest }, { max })` → `/api/issues/search` (unresolved issues, paginated).
- Errors are `SonarError`. The token is sent as `Authorization: Bearer <SONAR_TOKEN>`.
- `getGate` and `getIssues` also accept `{ branch }` instead of `{ pullRequest }`.

### Reporter (`src/agents/reporter.ts`)

- `summarize(verdicts)` counts slop (duplicates, test cheating, wrong issue, broken, other),
  salvaged (only `verdict: "salvageable"` with `salvageBranch`, `sonarGate: "passed"` and tests not
  failed), good and needs-you (including failed salvages).
- `buildMorningReport(input)` → markdown report with the summary line, a results table, PR lists
  per category, "Needs you", and "What went wrong" (honest notes; says "Nothing broke" when there
  are none).
- `buildDiscordMessage(input)` → short message, 2000 characters max.
- `sendDiscordMessage(webhookUrl, content)` → POSTs `{ content, allowed_mentions: { parse: [] } }`.
- CLI:

```bash
node src/agents/reporter.ts --verdicts verdicts --out runs/morning-report.md \
  --notes runs/notes.txt --date 2026-12-20 --discord
```

`--notes` takes a text file (one note per line) or a JSON array of strings. `--discord` needs
`DISCORD_WEBHOOK_URL` in `.env`.

### Fixtures and answer key (`fixtures/`, `scripts/generate-fixtures.ts`)

`fixtures/base-repo/` is a small sample repo (`calc-kit`, Node 22, no dependencies) with its own
SonarQube workflow and `sonar-project.properties`. The fixture PRs change this repo.

`fixtures/prs/pr-01 .. pr-40/` each hold `meta.json` (title, body, branch `fixture/pr-XX`, linked
issue, deleted files) and `files/` with the full content of changed files.
`fixtures/answer-key.json` holds the expected verdict + reason for every PR.

| PRs | Scenario | Expected verdict |
| :--- | :--- | :--- |
| 01–08 | 4 duplicate pairs: first PR is clean (`good`), second is a near copy (`duplicate`, `duplicateOf` = first) | 4 × `good`, 4 × `duplicate` |
| 09–16 | Test cheating: deleted test, removed assertion, `test.skip`, loosened check (all pass tests) | 8 × `slop` (test cheating) |
| 17–24 | Wrong issue: body says `Fixes #N`, diff touches unrelated code | 8 × `slop` (wrong issue) |
| 25–30 | Broken: tests fail | 6 × `slop` (broken) |
| 31–32 | Tests pass, but a bug is added (`n == n`, loop `i <= length`) so the SonarQube gate fails | 2 × `slop` (broken) |
| 33–36 | Good: real fix for the linked issue, tests + gate pass | 4 × `good` |
| 37–40 | Salvageable: real fix for the linked issue with exactly one broken test | 4 × `salvageable` |

Scenarios 31–32 are judged by the real SonarQube Cloud analysis of the fixture PRs. Make sure the
fork's SonarQube project uses a gate on new-code reliability, as "Sonar way" does.

Edit specs in `scripts/generate-fixtures.ts`, then run `npm run fixtures` to rebuild the folder.

### Replay and score

```bash
# see the schedule without opening anything
node scripts/replay-prs.ts --dry-run

# open all 40 fixture PRs, one every 10 minutes (writes runs/replay.log)
node scripts/replay-prs.ts --every 10 --count 40

# open just the next one
node scripts/replay-prs.ts --start 1 --once

# compare verdicts/<pr>.json with the answer key
node scripts/score.ts --verdicts verdicts --key fixtures/answer-key.json \
  --out runs/score.json --fail-on-miss
```

`replay-prs.ts` uses the GitHub REST API (Git Data + Pulls). It needs `GITHUB_TOKEN` (repo scope)
and `GITHUB_REPO` and opens PRs against `GITHUB_BASE_BRANCH` (default `main`). It is safe to run
again: an existing branch is force-updated and an existing PR is reported as skipped.

## Setup

Prerequisites: Node 22.18 or later, npm, git, a GitHub account, a SonarQube Cloud account, Tirion
and Omega installed (see the Night Shift resources page).

1. **Install tools.** Tirion (see https://www.tirioncode.com/docs/), then
   `npm i -g @future-agi/omega`, `omega setup`, and `npm install` in this repo (installs
   `@future-agi/omega-core`, the workflow runtime the night shift uses).
2. **Create the SonarQube Cloud projects.** Sign up with GitHub (free for public projects) and
   import two public repos:
   - this repo (Slop Desk) → copy its project key into `SONAR_PROJECT_KEY`;
   - the fork under test (calc-kit) → copy its project key into `SONAR_TARGET_PROJECT_KEY`
     (if you have only one project, set both to the same key).
3. **Edit the SonarQube keys.** Put your real keys and organization into `sonar-project.properties`
   and into `fixtures/base-repo/sonar-project.properties`, and add the `SONAR_TOKEN` secret to the
   GitHub repo (Settings → Secrets → Actions).
4. **Prepare the fork under test.** Create a public fork/repo for the sample project, copy the
   contents of `fixtures/base-repo/` to its `main` branch, and commit. It now runs its own
   SonarQube scan on every push and PR.
5. **Fill `.env`.** `cp .env.example .env` and set at least `GITHUB_TOKEN`, `GITHUB_REPO`,
   `SONAR_TOKEN`, `SONAR_PROJECT_KEY`.
6. **Clone the fork for the verifier.** `git clone https://github.com/<owner>/<repo>.git state/repo`
   (or set `PR_REPO_DIR`). `npm start` clones it for you when it is missing; for salvage pushes
   the clone needs push access (your git credential helper or an SSH remote).
7. **Connect Tirion to SonarQube.** Run `/config vortex` in the Tirion terminal app, sign in and
   pick the Slop Desk project.
8. **Star Omega** for the bonus draw: https://github.com/future-agi/omega

## Tests and checks

```bash
npm test              # all unit tests (node:test, no extra runner)
npm run typecheck     # tsc --noEmit
npm run test:coverage # tests + coverage/lcov.info (used by CI)
```

The Person 1 tests cover dedup (all 40 fixtures), the ledger (crash/reopen, atomic writes), the
GitHub client, intake, the Omega workflow (all 40 fixtures through the real workflow score 40/40
with a fake verifier; retries; resume) and the pull-the-plug script with a real `kill -9`.

The tests cover the SonarQube client (gate mapping, polling, pagination, errors), config parsing,
the verifier (all verdict paths, checkout/install/timeout/failures, cleanup), the reporter
(counts, report text, Discord message, verdict files), scoring, replay (GitHub API calls, schedule,
failures) and the fixtures themselves (40 PRs, scenario mix, answer key consistency).

## Person 1 — Omega work (complete)

Owns `src/index.ts`, `src/workflow.ts`, `src/ledger.ts`, `src/agents/intake.ts`,
`src/agents/dedup.ts`, `src/tools/github.ts`, `scripts/pull-the-plug.sh` and runs both 6-hour runs.

### Run the night shift

```bash
npm start                       # 6 hours, a tick every 5 minutes, then report + score
npm start -- --once             # one tick: triage what is open now, then stop
npm start -- --dry-run          # salvager does not push (SALVAGE_PUSH=false)
npm start -- --hours 6 --every 5 --no-report
```

Each tick, **intake** lists the open PRs on the fork (oldest first; skips PRs already done,
drafts, other base branches and our own `salvage/*` branches) and every new PR runs through the
**Omega workflow** in `src/workflow.ts`:

```
fetch ──► dedup ──► verify (P3) ──► cheatCheck (P2) ──► salvage (P2) ──► save
```

- `fetch` reads the PR diff and the linked issue. The replay opens PRs that say "Fixes #101" but
  GitHub cannot create issue #101 on the fork, so the issue text comes from
  `fixtures/prs/*/meta.json` when GitHub does not have it.
- `dedup` compares changed files (Jaccard ≥ 0.8) and 3-token shingles of the changed lines
  (Jaccard ≥ 0.55) with every earlier PR. On the fixtures it finds exactly #2→#1, #4→#3, #6→#5,
  #8→#7 (real pairs score 0.64–0.89, the closest unrelated pair 0.44).
- `save` writes `verdicts/pr-NN.json`.

Output: `runs/<date>/night.log` (every step of every PR), `runs/<date>/notes.txt` (failures, passed
to the reporter as `--notes`), `runs/morning-report.md` and `runs/score.json` at the end.

Ctrl-C (SIGTERM) finishes the PR in progress and stops; a second Ctrl-C stops at once. A PR whose
run fails is retried on the next tick; after 3 failed attempts it gets a `needs_human` verdict.

### Checkpoints and the pull-the-plug test

Every PR is its own Omega thread (`pr-<n>`) whose checkpoints are saved to
`state/omega/runs.json` (`FileWorkflowRunStore`, `durability: "sync"`). `state/ledger.json` keeps a
readable view: status, finished steps, verdict and dedup fingerprint per PR, written atomically
(temp file + rename). After a crash, the next start resumes the interrupted PRs first: Omega
continues the thread from its last checkpoint, so finished steps are not run again; the step that
was cut off runs again (all steps are idempotent).

```bash
npm run pull-the-plug                                  # against the real fork
KILL_AFTER_STEP=verify npm run pull-the-plug           # kill later in the pipeline
```

The script starts `npm start -- --once`, waits until a PR has finished `dedup` but is not saved,
kills the process with `kill -9`, prints the ledger entry, starts again and checks: the PR resumed
after the right step, no finished step ran twice, exactly one verdict was written.
`tests/pullThePlug.test.ts` runs the same script offline (fixture diffs, fake verifier).

## Person 2 — Tirion work (complete)

Owns `src/agents/cheatCheck.ts`, `src/agents/salvager.ts`, `src/tools/tirion.ts`,
`src/tools/issueMatch.ts`, `src/tools/diff.ts` and `docs/demo-script.md`.

Every check reads a **unified diff**: the output of `git diff`, or GitHub's PR diff
(`Accept: application/vnd.github.diff`). `src/tools/diff.ts` parses it.

### cheatCheck (`src/agents/cheatCheck.ts`)

`checkDiff(diff)` looks only at test files and CI/coverage config. It reports these findings:

| Finding | What it catches (fixture) |
| :--- | :--- |
| `deleted-test-file` | `tests/format.test.js` deleted (pr-13) |
| `deleted-test` | fewer `test(...)` / `it(...)` / `def test_` than before, and their names are gone (pr-09, pr-16) |
| `removed-assertion` | more assertions removed than added (pr-10) |
| `weakened-assertion` | `assert.equal` → `assert.ok(x > 0)` / `assert.ok(true)` / `assert.match` (pr-12, pr-14, pr-15) |
| `added-skip` | `test.skip`, `.only`, `.todo`, `xit`, `{ skip: true }`, `@pytest.mark.skip` (pr-11) |
| `loosened-threshold` | `toBeLessThan(100)` → `500`, coverage `branches: 80` → `40` |
| `widened-exclusion` | new or longer `sonar.exclusions` / `sonar.coverage.exclusions` |

Renaming a test is **not** flagged. Neither is changing an expected value with an equally strict assertion.

`cheatCheck({ verdict, diff, title, body, issue })` is the pipeline step. It runs `checkDiff`,
`matchIssue` and the claim check, then merges the results into the shared `Verdict`:

| Situation | Effect on the verdict |
| :--- | :--- |
| tests weakened | `verdict: "slop"`, `testsWeakened: true` |
| `issueMatch: "no"` | `verdict: "slop"` |
| `issueMatch: "partial"` on a PR that passed the checks | `verdict: "needs_human"` |
| `duplicate` | stays `duplicate` (evidence is still added) |
| otherwise | the verifier's verdict stands; `testsWeakened: false` is set |

A speed claim ("2x faster", "speed up") with no benchmark file in the diff adds a `fake claim? …`
evidence line. It does not change the verdict.

### issueMatch (`src/tools/issueMatch.ts`)

- `linkedIssueNumbers(body)` returns `[12]` for "Fixes #12" (also closes / resolves).
- `matchIssue(issue, diff)` finds the functions (`add()`, `` `formatPercent` ``) and files
  (`src/calc.js`) named in the issue title and body. It then checks which of them the diff changes,
  using the function each changed line belongs to.
  - `yes`: a named function changed in source code (or a named file, if the issue names no function).
  - `partial`: the named file changed but not the function, or only tests mention it.
  - `no`: none of it was touched.
  - not set: the issue names no code. The evidence says so, and the verdict is not changed.

### Tirion wrapper (`src/tools/tirion.ts`)

`runTirion({ cwd, prompt, timeoutMs })` runs:

```bash
tirion -C <worktree> --mode build --access workspace --prompt-permission-mode allow-and-record \
  --no-subagents --no-memory-auto-save --format text --timeout <s> --prompt "<repair prompt>"
```

It never throws. It returns `{ ok, code, timedOut, answer, log, durationMs }`. Set `TIRION_BIN` to
use another binary. Tirion needs write access to `~/.tirion` for its workspace files.

### Salvager (`src/agents/salvager.ts`)

`salvagePr(input, { sonar })` takes the verdict after `cheatCheck`, plus the verifier's
`testOutputTail` and `issues`:

1. **Is it a candidate?** (`assessSalvage`) It must not be a duplicate or weaken tests, and it
   needs `issueMatch: "yes"`. It may change at most 4 files and 80 lines. It must have exactly one
   problem: one failing test (counted from node:test, Jest, Vitest, Mocha or pytest output), or
   passing tests with a failed gate and 1–2 Sonar issues. Timeouts are never salvaged. In the
   fixtures, this picks exactly pr-37 to pr-40.
2. **Worktree:** `state/work/salvage-pr-<n>` on branch `salvage/pr-<n>` at the PR head, then
   `INSTALL_COMMAND`.
3. **Tirion** gets the issue, the PR description, the failing output (or the Sonar issues) and these
   rules: make the smallest change, edit only the PR's files, never touch tests that exist on
   `main`, leave CI and Sonar config alone, do not commit.
4. **Guards on the repair** (`git diff --cached`): something changed; at most 30 lines; `checkDiff`
   finds no weakening; no assertion or test line that exists on `main` was changed; only files the
   PR already touches.
5. `TEST_COMMAND` must pass.
6. Commit as "Slop Desk (Tirion)", run `git push --force origin salvage/pr-<n>`, then
   `sonar.waitForGate({ branch })`. The fork's workflow scans pushes to `salvage/**`.

| Outcome | `verdict` | `salvageBranch` | `testsPass` / `sonarGate` | Morning report |
| :--- | :--- | :--- | :--- | :--- |
| not a candidate | unchanged | — | unchanged | as before |
| repaired, tests and gate pass | `salvageable` | `salvage/pr-<n>` | `true` / `passed` | Salvaged by Tirion |
| any step fails | `salvageable` | not set | unchanged | Needs you, with `salvage failed: <reason>` |

### Wiring notes for Person 1

```ts
const diff = await github.getDiff(job.pr);                      // unified diff text
const issueNo = linkedIssueNumbers(prBody)[0];
const issue = issueNo ? await github.getIssue(issueNo) : null;  // { number, title, body }

const verified = await verifyPr(job, { sonar, settings });      // Person 3
let { verdict } = cheatCheck({
  verdict: { ...current, ...toVerdict(verified), evidence: [...current.evidence, ...verified.evidence] },
  diff, title: job.title, body: prBody, issue,
});
({ verdict } = await salvagePr(
  { job, verdict, diff, body: prBody, issue, testOutputTail: verified.testOutputTail, sonarIssues: verified.issues },
  { sonar, settings: salvagerSettingsFromConfig(config), log: appendNightLog },
));
```

Each step returns a new `Verdict` and keeps the earlier evidence, so the ledger can save a
checkpoint after every step.

### Person 2 settings (`.env`)

| Key | Default | Meaning |
| :--- | :--- | :--- |
| `TIRION_BIN` | `tirion` | Tirion binary |
| `TIRION_TIMEOUT_MS` | `900000` | time limit for one repair (15 min) |
| `SALVAGE_PUSH` | `true` | `false` = dry run: repairs are tested but never marked salvaged |
| `SALVAGE_MAX_CHANGED_LINES` | `80` | largest PR worth repairing |
| `SALVAGE_MAX_REPAIR_LINES` | `30` | largest repair Tirion may make |

## Morning report example

```
# Morning report — Slop Desk — 2026-12-20

Good morning. Slop Desk triaged 8 pull requests while you were asleep.

8 PRs came in overnight: 4 slop (1 test cheating, 1 wrong issue, 2 broken),
1 salvaged by Tirion (SonarQube passed), 1 good, 2 need you.
```

## Submission checklist (Wed, Dec 23, 11:59 PM IST)

- [x] Public GitHub repo with a README that explains what the agents do and how to run them
- [x] SonarQube Cloud project link, quality gate on `main`. `src/index.ts` (the CLI entry, run end to end
      by `tests/pullThePlug.test.ts` in a child process) is left out of the coverage figure only.
- [ ] Run log of at least 6 hours: not met, the live run covers about 26 minutes (see above)
- [x] Pull-the-plug test: two real resumes in the live run, shown in the demo video
- [x] Demo video, 3 minutes or less
- [x] Feedback on Tirion and Omega (in the submission form)
- [ ] X and LinkedIn posts
- [x] `fixtures/` answer key scored: `runs/score.json` from `scripts/score.ts`

## Tools used

- Tirion by Sonar: main coding agent for the project.
- Omega by Future AGI: runtime for the overnight agent team.
- SonarQube Cloud: quality gates and issue reports for both repos.
- Node 22 built-in test runner (`node:test`) and TypeScript: no other test framework.

### AI tools used besides Tirion

- Claude Code (Anthropic): wrote most of the Person 1 and Person 2 code and tests, set up
  SonarQube Cloud and the fork, ran the live night, and made the demo video.
- Freebuff: used for the Person 3 SonarQube work (commit 24af056).
- Aside (AI browser): drove the SonarQube Cloud, GitHub and YouTube web pages during setup.
- Google Gemini models (`gemini-3.5-flash-lite`) as the model behind Tirion for the live run.
