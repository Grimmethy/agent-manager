#!/usr/bin/env bash
# Test: a TERM/INT that arrives while review-task.js is running must not stop the runner before the approved/blocked move.
# Uses a stub review-task.js (via PACKAGE_SRC_DIR), temp dirs, and a local stub Ollama endpoint. No live reviewer, no live queue.
# Run: bash scripts/review-runner.test.sh
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REAL_SRC="${SCRIPT_DIR}/../src"
RUNNER="${SCRIPT_DIR}/review-runner.sh"
TMP="$(mktemp -d)"
OLLAMA_PORT=18434
SERVER_PID=""
RUNNER_PID=""
TASK=task-stop-flag-1

cleanup() {
  [[ -n "$RUNNER_PID" ]] && kill "$RUNNER_PID" 2>/dev/null
  [[ -n "$SERVER_PID" ]] && kill "$SERVER_PID" 2>/dev/null
  rm -rf "$TMP"
}
trap cleanup EXIT

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  cat "$TMP/runner.out" >&2 2>/dev/null
  exit 1
}

PIPE="$TMP/pipeline"
INST="$TMP/instances"
PKG="$TMP/src"
STARTED="$TMP/stub-started"
mkdir -p "$PIPE/queue/review" "$PIPE/queue/approved" "$PIPE/queue/blocked" "$INST" "$PKG"

# Every real src module is linked in; review-task.js is replaced by the stub below.
for f in "$REAL_SRC"/*; do ln -s "$f" "$PKG/"; done
rm -f "$PKG/review-task.js"
cat > "$PKG/review-task.js" <<'EOF'
const fs = require('fs');
fs.writeFileSync(process.env.STUB_STARTED, 'started');
fs.writeFileSync(process.env.STUB_STARTED + '.class', String(process.env.AGENT_MANAGER_LEASE_CLASS));
setTimeout(() => process.stdout.write(JSON.stringify({ succeeded: true, verdict: 'approved', reasons: [] })), 2000);
EOF

# Local stub Ollama endpoint so the runner's reachability probe passes.
node -e 'require("http").createServer((q, s) => s.end("{}")).listen(Number(process.argv[1]), "127.0.0.1")' "$OLLAMA_PORT" &
SERVER_PID=$!
sleep 1

printf '%s\n' "{\"id\":\"$TASK\",\"title\":\"stop-flag test\",\"status\":\"needs-review\"}" > "$PIPE/queue/review/$TASK.json"

env AGENT_MANAGER_REPO_ROOT="$TMP" AGENT_MANAGER_PIPELINE_DIR="$PIPE" AGENT_MANAGER_INSTANCES_DIR="$INST" \
  PACKAGE_SRC_DIR="$PKG" OLLAMA_URL="http://127.0.0.1:$OLLAMA_PORT" MODEL_URL="http://127.0.0.1:$OLLAMA_PORT" REVIEW_TASK_JS="$PKG/review-task.js" \
  AGENT_MANAGER_POOL_BORROW=false AGENT_MANAGER_PREMIUM_REACH=false STUB_STARTED="$STARTED" \
  bash "$RUNNER" review-test --once >"$TMP/runner.out" 2>&1 &
RUNNER_PID=$!

# Wait until the stub review is in progress (bounded: about 20 s).
for _ in $(seq 1 100); do [[ -f "$STARTED" ]] && break; sleep 0.2; done
[[ -f "$STARTED" ]] || fail "stub review never started"

# While the review runs, the endpoint's lock is free for anyone else.
flock -n "$INST/.pipeline-single-flight.ollama-127.0.0.1-$OLLAMA_PORT.lock" true || fail "the runner holds the endpoint lock during the review"
[[ "$(cat "$STARTED.class")" == review ]] || fail "review calls do not run in the lease class 'review'"

# Send TERM while review-task.js is running.
kill -TERM "$RUNNER_PID"
rc=0
wait "$RUNNER_PID" || rc=$?
RUNNER_PID=""

grep -q 'SIGTERM/SIGINT received' "$TMP/runner.out" || fail "runner did not report the TERM"
[[ -f "$PIPE/queue/approved/$TASK.json" ]] || fail "approved move did not happen after TERM"
[[ ! -f "$PIPE/queue/review/$TASK.json" ]] || fail "task still in review/ after TERM"
[[ "$rc" -eq 10 ]] || fail "runner exit $rc, expected 10 (--once: reviewed one item)"

printf 'PASS: TERM during a stubbed review still performed the approved move (exit %s)\n' "$rc"
