#!/usr/bin/env bash
# pull-the-plug.sh (Person 1): the "pull the plug" test for the demo.
#
#   1. starts the night shift,
#   2. waits until a PR is in the middle of the pipeline (a step finished, the PR not saved),
#   3. kills the process with SIGKILL (no clean shutdown, like pulling the power cord),
#   4. shows what the ledger says was in flight,
#   5. starts the night shift again and waits until that PR is saved,
#   6. checks that no finished step ran twice and that the PR got exactly one verdict.
#
# Usage:
#   scripts/pull-the-plug.sh                 # real run: node src/index.ts --once --no-report
#   NIGHT_CMD="node src/index.ts --once --dry-run" scripts/pull-the-plug.sh
#   KILL_AFTER_STEP=verify scripts/pull-the-plug.sh   # kill once this step has finished
#
# Exit code 0 = the PR resumed from its checkpoint and finished once.

set -euo pipefail

cd "$(dirname "$0")/.."

NIGHT_CMD=${NIGHT_CMD:-"node --disable-warning=OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT src/index.ts --once --no-report"}
LEDGER=${LEDGER:-state/ledger.json}
KILL_AFTER_STEP=${KILL_AFTER_STEP:-dedup}
WAIT_SECONDS=${WAIT_SECONDS:-900}
OUT_DIR=${OUT_DIR:-runs/pull-the-plug}

mkdir -p "$OUT_DIR"
FIRST_LOG="$OUT_DIR/first-run.log"
SECOND_LOG="$OUT_DIR/second-run.log"
: >"$FIRST_LOG"
: >"$SECOND_LOG"

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

# Print "<pr> <step>" of a PR that is in the middle of the pipeline, if any.
in_flight() {
  [ -f "$LEDGER" ] || return 0
  node -e '
    const fs = require("node:fs");
    const [path, step] = process.argv.slice(1);
    let data; try { data = JSON.parse(fs.readFileSync(path, "utf8")); } catch { process.exit(0); }
    for (const e of Object.values(data.entries)) {
      if (e.status === "running" && Array.isArray(e.steps) && e.steps.includes(step)) {
        console.log(e.pr + " " + e.step + " " + e.steps.join(","));
        process.exit(0);
      }
    }' "$LEDGER" "$KILL_AFTER_STEP"
}

say "1. Starting the night shift: $NIGHT_CMD"
# shellcheck disable=SC2086
$NIGHT_CMD >"$FIRST_LOG" 2>&1 &
PID=$!
echo "pid $PID (log: $FIRST_LOG)"

say "2. Waiting for a PR to finish the '$KILL_AFTER_STEP' step"
deadline=$((SECONDS + WAIT_SECONDS))
FLIGHT=""
while [ $SECONDS -lt $deadline ]; do
  FLIGHT=$(in_flight || true)
  [ -n "$FLIGHT" ] && break
  if ! kill -0 "$PID" 2>/dev/null; then
    echo "The night shift exited before any PR reached '$KILL_AFTER_STEP'. Last lines:"
    tail -n 20 "$FIRST_LOG"
    exit 1
  fi
  sleep 0.2
done
if [ -z "$FLIGHT" ]; then
  echo "No PR reached '$KILL_AFTER_STEP' within ${WAIT_SECONDS}s."
  kill -9 "$PID" 2>/dev/null || true
  exit 1
fi
read -r PR STEP STEPS <<<"$FLIGHT"

say "3. Pulling the plug: kill -9 $PID while PR #$PR is in flight (last step: $STEP)"
kill -9 "$PID"
wait "$PID" 2>/dev/null || true
echo "killed."

say "4. What the ledger says"
node -e '
  const e = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).entries[process.argv[2]];
  console.log(JSON.stringify({ pr: e.pr, status: e.status, step: e.step, steps: e.steps, attempts: e.attempts, verdict: e.verdict?.verdict }, null, 2));
' "$LEDGER" "$PR"
echo "Steps finished before the kill: $STEPS"

say "5. Starting the night shift again"
# shellcheck disable=SC2086
$NIGHT_CMD >"$SECOND_LOG" 2>&1 &
PID=$!
deadline=$((SECONDS + WAIT_SECONDS))
while [ $SECONDS -lt $deadline ]; do
  status=$(node -e '
    try { const e = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).entries[process.argv[2]]; console.log(e?.status ?? ""); } catch { console.log(""); }
  ' "$LEDGER" "$PR")
  [ "$status" = "done" ] && break
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
  sleep 0.5
done
if kill -0 "$PID" 2>/dev/null; then
  # The PR is saved; stop this run cleanly (SIGTERM finishes the PR in progress).
  kill -TERM "$PID" 2>/dev/null || true
fi
wait "$PID" 2>/dev/null || true
grep -E "PR #$PR: " "$SECOND_LOG" | sed -n '1,12p' || true

say "6. Checks"
fail=0
if grep -q "PR #$PR: resuming after $STEP" "$SECOND_LOG"; then
  echo "ok   PR #$PR resumed after '$STEP'"
else
  echo "FAIL PR #$PR did not resume after '$STEP'"; fail=1
fi
IFS=',' read -r -a DONE_STEPS <<<"$STEPS"
for step in "${DONE_STEPS[@]}"; do
  if grep -q "PR #$PR: $step done" "$SECOND_LOG"; then
    echo "FAIL step '$step' ran again after the restart"; fail=1
  else
    echo "ok   step '$step' was not repeated"
  fi
done
saves=$( (cat "$FIRST_LOG" "$SECOND_LOG" | grep -c "PR #$PR: verdict saved") || true)
if [ "$saves" = "1" ]; then
  echo "ok   PR #$PR got exactly one verdict"
else
  echo "FAIL PR #$PR was saved $saves times"; fail=1
fi
final=$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).entries[process.argv[2]].status)' "$LEDGER" "$PR")
echo "ledger status of PR #$PR: $final"
[ "$final" = "done" ] || fail=1

if [ $fail -eq 0 ]; then say "PASS: the night shift survived the plug being pulled"; else say "FAIL"; fi
exit $fail
