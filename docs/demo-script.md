# Demo video plan (3:00 max)

Owner: Person 2 (records the Tirion clips, edits the video). Person 1 records the Omega run and
the pull-the-plug clip. Person 3 records the SonarQube Cloud screens and the morning report.

The submission rules say the video must show three things. Each has its own scene:

1. **Tirion building the project, with SonarQube checks:** scenes 2 and 5.
2. **The agents at work:** scenes 3 and 4.
3. **The pull-the-plug test:** scene 6.

## Shot list

| # | Time | Scene | On screen | Voice-over (short) |
|---|------|-------|-----------|--------------------|
| 1 | 0:00–0:15 | Hook | GitHub PR list on the fork: 40 open PRs, many titled "Speed up…" or "Fixes #…" | "A maintainer wakes up to 40 AI-written PRs. Most are slop. Slop Desk triages them overnight." |
| 2 | 0:15–0:40 | Tirion builds it | Tirion TUI writing `src/agents/cheatCheck.ts`, then running `npm test`. Cut to SonarQube Cloud: Slop Desk project, quality gate **Passed** on `main`. | "Every line of Slop Desk was written with Tirion, and SonarQube Cloud gates every push." |
| 3 | 0:40–1:15 | Night shift starts | Terminal: `node src/index.ts` (Omega workflow). The log scrolls: intake → dedup → verifier → cheatCheck → salvager. Split screen: `scripts/replay-prs.ts` opening one PR every 10 min (sped up). | "Omega runs the agent team. A new PR arrives, and it's checked out, tested and scanned." |
| 4 | 1:15–1:55 | What it catches | Three quick zooms into `verdicts/*.json` and night.log: **pr-12** (`assert.equal` → `assert.ok(x > 0)`: "assertion weakened"), **pr-20** ("issue #104 is about formatPercent(), but the PR only changes src/calc.js"), **pr-31** (tests pass, SonarQube gate failed: identical sub-expressions). | "Weakened tests, PRs that don't fix their issue, bugs only SonarQube sees." |
| 5 | 1:55–2:25 | Tirion salvages | Night log for **pr-37**: "small fix for #113 with 1 failing test; sending to Tirion". Tirion's one-line answer. `git show salvage/pr-37` (a 1-line test fix). SonarQube Cloud: branch `salvage/pr-37`, gate **Passed**. Then the refusal: the **pr-38** log line "repair changes a test that exists on main", so it goes to "Needs you". | "Small real fixes with one problem go to Tirion. The repair is kept only if the tests and the SonarQube gate pass, and Tirion is not allowed to cheat either." |
| 6 | 2:25–2:45 | Pull the plug | `scripts/pull-the-plug.sh`: `kill -9` in the middle of a PR, restart, and the log shows "resuming PR #23 at step cheatCheck" from `state/ledger.json`. | "Kill it mid-PR. It resumes from the last checkpoint." |
| 7 | 2:45–3:00 | Morning report | `runs/morning-report.md` and the Discord message: "40 PRs came in overnight: … salvaged by Tirion (SonarQube passed), … need you." `runs/score.json` accuracy. | "Wake up to a sorted inbox. Built with Tirion, run on Omega, gated by SonarQube." |

## Clips to record (Person 2)

Record at 1920×1080, terminal font 18 pt or larger, dark theme, one clip per file.

- **clip-tirion-build.mp4:** Tirion session in this repo:
  `tirion "Add a check to cheatCheck that flags widened sonar.exclusions, with a test"`.
  Show the diff it writes, then `npm test` going green. 20 s after the cut.
- **clip-tirion-salvage.mp4:** one real salvage of pr-37 on the fork:
  let the night run reach pr-37 (with `SALVAGE_PUSH=true`), then in the fork clone (`state/repo`):
  ```bash
  git fetch origin salvage/pr-37
  git log --oneline -2 origin/salvage/pr-37
  git show origin/salvage/pr-37 --stat
  ```
  Then the SonarQube Cloud branch page for `salvage/pr-37` with the gate **Passed**.
- **clip-tirion-refusal.mp4:** night.log lines for pr-38 showing
  `salvage failed: repair changes a test that exists on main` (or whichever guard fired).
- **clip-cheatcheck.mp4:** `npm test -- --test-name-pattern="cheatCheck flags all 8"` passing,
  then `cat verdicts/pr-12.json` with the "assertion weakened" evidence.

## Editing notes

- Speed up waits (Sonar analysis, the 10-minute replay gaps) at 8–16×, and show a small "×16" tag.
- Put real numbers on screen only after the night run (from `runs/morning-report.md` and
  `runs/score.json`). Do not put placeholder numbers in the final cut.
- Captions on: judges often watch muted.
- End card: repo URL, SonarQube Cloud project URL, "Built with Tirion · Omega · SonarQube Cloud".
- Export H.264 MP4, under 3:00, and check the length before uploading.

## Before recording

- [ ] Fork has `fixtures/base-repo` on `main`, and its workflow scans `salvage/**` pushes
- [ ] `SONAR_TOKEN` secret set on the fork; the gate uses "Sonar way" (new-code reliability)
- [ ] `tirion doctor` is clean; Tirion is signed in to a provider; `/config vortex` is connected
- [ ] `.env` filled in (see `.env.example`, including the Tirion salvager section)
- [ ] `npm test` and `npm run typecheck` green on the recorded commit
