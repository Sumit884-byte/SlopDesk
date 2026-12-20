# Slop Desk

Night Shift hackathon project (WeMakeDevs, Sonar, Future AGI). Overnight agents triage incoming
pull requests for a repo, so the maintainer wakes up to a sorted inbox instead of a pile of
AI-written PRs.

Built with **Tirion** (Sonar's coding agent), run on **Omega** (Future AGI), gated by
**SonarQube Cloud**. All agents work only on our own fork.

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
│   ├── index.ts                  P1  starts the night shift            (pending, Person 1)
│   ├── workflow.ts               P1  Omega workflow                    (pending, Person 1)
│   ├── ledger.ts                 P1  checkpoints                       (pending, Person 1)
│   ├── types.ts                  shared Verdict / PrJob / SonarIssue
│   ├── config.ts                 P3  reads .env                        (done)
│   ├── agents/
│   │   ├── intake.ts             P1  (pending, Person 1)
│   │   ├── dedup.ts              P1  (pending, Person 1)
│   │   ├── salvager.ts           P2  (pending, Person 2)
│   │   ├── cheatCheck.ts         P2  (pending, Person 2)
│   │   ├── command.ts            P3  command-line parser for the verifier (done)
│   │   ├── verifier.ts           P3  (done)
│   │   └── reporter.ts           P3  (done)
│   ├── tools/
│   │   ├── github.ts             P1  (pending, Person 1)
│   │   ├── tirion.ts             P2  (pending, Person 2)
│   │   ├── issueMatch.ts         P2  (pending, Person 2)
│   │   └── sonar.ts              P3  SonarQube Cloud API client       (done)
├── scripts/
│   ├── replay-prs.ts             P3  opens one fixture PR every 10 min (done)
│   ├── score.ts                  P3  compares verdicts with the answer key (done)
│   ├── generate-fixtures.ts      P3  rebuilds fixtures/ from specs    (done)
│   └── pull-the-plug.sh          P1  (pending, Person 1)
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
│   └── replay.test.ts            P3  (done)
├── sonar-project.properties      P3  SonarQube settings for this repo (done)
├── .github/workflows/sonar.yml   P3  scan on every push + PR          (done)
├── .env.example                  P3  all environment values           (done)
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
   `npm i -g @future-agi/omega`, `omega setup`, and `npm install` in this repo.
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
   (or set `PR_REPO_DIR`).
7. **Connect Tirion to SonarQube.** Run `/config vortex` in the Tirion terminal app, sign in and
   pick the Slop Desk project.
8. **Star Omega** for the bonus draw: https://github.com/future-agi/omega

## Tests and checks

```bash
npm test              # all unit tests (node:test, no extra runner)
npm run typecheck     # tsc --noEmit
npm run test:coverage # tests + coverage/lcov.info (used by CI)
```

The tests cover the SonarQube client (gate mapping, polling, pagination, errors), config parsing,
the verifier (all verdict paths, checkout/install/timeout/failures, cleanup), the reporter
(counts, report text, Discord message, verdict files), scoring, replay (GitHub API calls, schedule,
failures) and the fixtures themselves (40 PRs, scenario mix, answer key consistency).

## Person 1 — Omega (to be completed by Person 1)

Owns `src/index.ts`, `src/workflow.ts`, `src/ledger.ts`, `src/agents/intake.ts`,
`src/agents/dedup.ts`, `src/tools/github.ts`, `scripts/pull-the-plug.sh` and runs both 6-hour runs.

Wiring notes for Person 1:

- Read settings with `loadConfig()` from `src/config.ts`.
- Create the SonarQube client for the fork under test:

```ts
const sonar = new SonarClient({
  token: config.sonarToken,
  projectKey: config.sonarTargetProjectKey,
  hostUrl: config.sonarHostUrl,
  pollMs: config.sonarPollMs,
  timeoutMs: config.sonarTimeoutMs,
});

const result = await verifyPr(job, {
  sonar,
  settings: {
    repoDir: config.prRepoDir,
    workRoot: config.workDir,
    installCommand: config.installCommand,
    testCommand: config.testCommand,
    commandTimeoutMs: config.commandTimeoutMs,
    sonarTimeoutMs: config.sonarTimeoutMs,
  },
  log: (line) => appendNightLog(line),
});
```

- Merge `toVerdict(result)` into the PR's verdict (keep evidence from the other agents) and save
  `verdicts/pr-<nn>.json`.
- Write night failures (for example "PR #31 benchmark timed out") to a notes file and pass it to
  the reporter (`--notes`), so "What went wrong" is honest.

## Person 2 — Tirion (to be completed by Person 2)

Owns `src/agents/salvager.ts`, `src/agents/cheatCheck.ts`, `src/tools/tirion.ts`,
`src/tools/issueMatch.ts`, `docs/demo-script.md`.

Wiring notes for Person 2:

- `cheatCheck` sets `testsWeakened: true` on the shared verdict (plus evidence).
- `issueMatch` sets `issueMatch: "yes" | "partial" | "no"`; linked issue details are in each
  fixture's `meta.json` under `issue` (`number`, `title`, `body`).
- The salvager keeps a fix only when the verifier's `sonarGate === "passed"` and `testsPass === true`;
  otherwise leave `verdict: "salvageable"` without `salvageBranch` (the report then lists it under
  "Needs you").

## Morning report example

```
# Morning report — Slop Desk — 2026-12-20

Good morning. Slop Desk triaged 8 pull requests while you were asleep.

8 PRs came in overnight: 4 slop (1 test cheating, 1 wrong issue, 2 broken),
1 salvaged by Tirion (SonarQube passed), 1 good, 2 need you.
```

## Submission checklist (Wed, Dec 23, 11:59 PM IST)

- [ ] Public GitHub repo with a README that explains what the agents do and how to run them
- [ ] SonarQube Cloud project link, quality gate passing on `main`
- [ ] Run log of at least 6 hours in `runs/<date>/night.log` (Person 1)
- [ ] Pull-the-plug test shown in the demo video (Person 1 + Person 2)
- [ ] Demo video, 3 minutes or less, showing Tirion building the project with SonarQube checks,
      the agents at work, and the pull-the-plug test (Person 2 edits)
- [ ] Feedback form on Tirion and Omega
- [ ] X and LinkedIn posts, tagging Sonar, Future AGI and WeMakeDevs (Person 3)
- [ ] `fixtures/` answer key scored: `runs/score.json` from `scripts/score.ts`

## Tools used

- Tirion by Sonar: main coding agent for the project.
- Omega by Future AGI: runtime for the overnight agent team.
- SonarQube Cloud: quality gates and issue reports for both repos.
- Node 22 built-in test runner (`node:test`) and TypeScript: no other test framework.
