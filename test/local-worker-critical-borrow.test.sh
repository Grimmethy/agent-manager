#!/usr/bin/env bash
# local-worker-critical-borrow.test.sh -- fixture tests for borrow_critical_from_project in local-worker.sh
#
# Verifies the critical reach behavior: when the critical slot names a task in ANOTHER registered
# project, the borrow tick is chosen; when empty or naming home, it is skipped. Also tests the
# recursion guard (a borrowed tick does not itself borrow).
#
# Fixtures: two pipeline dirs under a temp root -- home (active) and other (the target). The
# critical slot in home points to a task in other. The other project has a pending task to claim.
#
# Does NOT run against live queues: run_worker gives the worker its own repo, pipeline, domains file, HOME, state folders and a closed model port, all
# under the temp root, whatever the shell that starts this script has exported. require_temp_paths stops the script when one of them is not.

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PACKAGE_SRC_DIR="$REPO_ROOT/src"
SCRIPTS_DIR="$REPO_ROOT/scripts"

# ---------------------------------------------------------------------------
# Fixture setup / teardown
# ---------------------------------------------------------------------------

TMPROOT=""
HOME_PIPE=""
OTHER_REPO=""
OTHER_PIPE=""
INSTANCES=""
PROJECTS_JSON=""
CLEANED_UP=false

cleanup() {
  if "$CLEANED_UP"; then return; fi
  CLEANED_UP=true
  if [[ -n "$TMPROOT" && -d "$TMPROOT" ]]; then
    rm -rf "$TMPROOT"
  fi
}
trap cleanup EXIT

setup_fixtures() {
  TMPROOT="$(mktemp -d "${TMPDIR:-/tmp}/local-worker-critical-XXXXXX")"
  HOME_PIPE="$TMPROOT/home/pipeline"
  OTHER_REPO="$TMPROOT/other"
  OTHER_PIPE="$OTHER_REPO/pipeline"
  INSTANCES="$TMPROOT/instances"
  PROJECTS_JSON="$TMPROOT/projects.json"

  # Create pipeline directory structures
  for stage in adhoc derived pending review approved done blocking needs-clarification coordinating awaiting-confirm; do
    mkdir -p "$HOME_PIPE/queue/$stage"
    mkdir -p "$OTHER_PIPE/queue/$stage"
  done
  mkdir -p "$INSTANCES"

  # Create task-domains.json for each
  printf '{"domains":[]}\n' > "$HOME_PIPE/task-domains.json"
  printf '{"domains":[]}\n' > "$OTHER_PIPE/task-domains.json"

  # Create projects.json: home is active, other is a registered project
  cat > "$PROJECTS_JSON" <<'PROJEOF'
[
  {
    "label": "home",
    "repoRoot": "%HOME_REPO%",
    "pipelineDir": "%HOME_PIPE%",
    "pool": false
  },
  {
    "label": "other",
    "repoRoot": "%OTHER_REPO%",
    "pipelineDir": "%OTHER_PIPE%",
    "pool": true
  }
]
PROJEOF
  sed -i "s|%HOME_REPO%|$HOME_PIPE/..|g" "$PROJECTS_JSON"
  sed -i "s|%HOME_PIPE%|$HOME_PIPE|g" "$PROJECTS_JSON"
  sed -i "s|%OTHER_REPO%|$OTHER_REPO|g" "$PROJECTS_JSON"
  sed -i "s|%OTHER_PIPE%|$OTHER_PIPE|g" "$PROJECTS_JSON"

  # Create a task in other/pending that the critical borrow will claim
  cat > "$OTHER_PIPE/queue/pending/T-CRIT.json" <<EOF
{
  "id": "T-CRIT",
  "title": "Critical task in another project",
  "status": "pending",
  "source": "adhoc"
}
EOF

  # Set the critical slot to point to T-CRIT
  export AGENT_MANAGER_PROJECTS_PATH="$PROJECTS_JSON"
  export AGENT_MANAGER_INSTANCES_DIR="$INSTANCES"
  export AGENT_MANAGER_CRITICAL_STATE_DIR="$INSTANCES"
  export AGENT_MANAGER_REPO_ROOT="$TMPROOT/home"
  export AGENT_MANAGER_PIPELINE_DIR="$HOME_PIPE"
  export AGENT_MANAGER_DOMAINS_PATH="$HOME_PIPE/task-domains.json"
  mkdir -p "$TMPROOT/userhome"
  require_temp_paths
}

# under_temp_root <path> -> 0 only for an existing path inside this run's temp root (links resolved)
under_temp_root() {
  local real root
  [[ -n "${1:-}" && -n "$TMPROOT" ]] || return 1
  real="$(realpath -e -- "$1" 2>/dev/null)" && root="$(realpath -e -- "$TMPROOT" 2>/dev/null)" || return 1
  [[ "$real" == "$root"/* ]]
}

# Called before any worker starts: stop the whole script rather than run a worker on a pipeline that is not this run's own.
require_temp_paths() {
  local p
  for p in "$AGENT_MANAGER_REPO_ROOT" "$AGENT_MANAGER_PIPELINE_DIR" "$AGENT_MANAGER_DOMAINS_PATH" "$AGENT_MANAGER_INSTANCES_DIR" "$AGENT_MANAGER_CRITICAL_STATE_DIR"; do
    under_temp_root "$p" || { printf 'STOP: %s is not under the temp root %s\n' "$p" "$TMPROOT" >&2; exit 1; }
  done
}

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

# write_critical <repo root>: the critical list of this run, written as test data (only the owner sets one through critical-state.js)
write_critical() {
  printf '{"items":[{"type":"task","id":"T-CRIT","setAt":"2026-12-26T00:00:00.000Z","setBy":"test-data","project":"%s"}]}\n' "$1" > "$AGENT_MANAGER_CRITICAL_STATE_DIR/critical-state.json"
}

# run_worker [NAME=value ...]: one --once tick of the real worker, on this run's own folders only. The model port is closed and no task source is on,
# so nothing reaches a model. Extra settings go last.
run_worker() {
  require_temp_paths
  env -u AGENT_MANAGER_DISPATCH_TASK_ID -u LOCAL_WORKER_PIN_ONLY -u AGENT_MANAGER_NODE_ID \
    HOME="$TMPROOT/userhome" OLLAMA_URL=http://127.0.0.1:9 MODEL_URL=http://127.0.0.1:9 LOCAL_MODEL=none AGENT_MANAGER_ENDPOINT_PROBE=off \
    AGENT_MANAGER_TASK_SOURCES=none-such AGENT_MANAGER_STATE_DIR="$TMPROOT/state" AGENT_MANAGER_POOL_STATE_PATH="$TMPROOT/pool-state.json" \
    AGENT_MANAGER_MEM_PRESSURE_MARKER="$TMPROOT/no-pressure.json" "$@" \
    bash "$SCRIPTS_DIR/local-worker.sh" "test-worker" --once 2>&1
}

# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------

PASS=0
FAIL=0

assert_eq() {
  local desc="$1" expected="$2" actual="$3"
  if [[ "$expected" == "$actual" ]]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL: %s\n  expected: %s\n  actual:   %s\n' "$desc" "$expected" "$actual"
  fi
}

assert_match() {
  local desc="$1" pattern="$2" text="$3"
  if echo "$text" | grep -qE "$pattern"; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL: %s\n  pattern: %s\n  text: %s\n' "$desc" "$pattern" "$text"
  fi
}

assert_not_match() {
  local desc="$1" pattern="$2" text="$3"
  if ! echo "$text" | grep -qE "$pattern"; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL: %s\n  should NOT match: %s\n  text: %s\n' "$desc" "$pattern" "$text"
  fi
}

assert_exit_zero() {
  local desc="$1" code="$2"
  if [[ "$code" -eq 0 ]]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL: %s (exit %s)\n' "$desc" "$code"
  fi
}

# --- Test 0: a folder outside the temp root is refused ---
test_00_only_temp_paths() {
  echo "=== Test 0: The worker is only ever given folders under the temp root ==="
  setup_fixtures
  local rc=0
  under_temp_root "$HOME_PIPE" || rc=$?
  assert_exit_zero "Test 0 - the temp pipeline is accepted" "$rc"
  rc=0; under_temp_root "$REPO_ROOT" || rc=$?
  assert_eq "Test 0 - the repo's own folder is refused" "1" "$rc"
  ln -s "$REPO_ROOT" "$TMPROOT/link"
  rc=0; under_temp_root "$TMPROOT/link" || rc=$?
  assert_eq "Test 0 - a link out of the temp root is refused" "1" "$rc"
  rc=0; ( AGENT_MANAGER_PIPELINE_DIR="$REPO_ROOT"; run_worker ) >/dev/null 2>&1 || rc=$?
  assert_eq "Test 0 - run_worker stops before it starts a worker there" "1" "$rc"
}

# --- Test 1: Borrow is chosen when slot names another project ---
test_01_borrow_chosen() {
  echo "=== Test 1: Borrow is chosen when slot names another project ==="
  setup_fixtures

  # Set the critical slot
  write_critical "$OTHER_REPO"

  # Run the worker with a mock MODEL_URL (local-worker.sh requires it)
  local output
  output="$(run_worker)"
  local rc=$?

  # The borrow should have been chosen (output should mention borrowing)
  if echo "$output" | grep -q "borrowing a tick from"; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL: Test 1 - borrow not chosen\n  output: %s\n' "$output"
  fi

  # The borrowed tick claimed the task. With no model to reach it then puts it back, so the claim log is the proof, not the folder.
  if grep -q '"taskId":"T-CRIT"' "$INSTANCES/critical-claim-audit.log" 2>/dev/null; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL: Test 1 - task not claimed\n'
  fi
}

# --- Test 2: Borrow is skipped when slot is empty ---
test_02_skipped_when_empty() {
  echo "=== Test 2: Borrow is skipped when slot is empty ==="
  setup_fixtures

  # Clear the critical slot
  node -e "
    const cs = require('$PACKAGE_SRC_DIR/critical-state.js');
    for (const item of cs.readCriticalList('$HOME_PIPE')) cs.clearCritical('$HOME_PIPE', item.id);
  "

  # Run the worker
  local output
  output="$(run_worker)"
  local rc=$?

  # The borrow should NOT have been chosen
  if ! echo "$output" | grep -q "borrowing a tick from"; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL: Test 2 - borrow chosen when it should be skipped\n  output: %s\n' "$output"
  fi
}

# --- Test 3: Borrow is skipped when slot names home ---
test_03_skipped_when_home() {
  echo "=== Test 3: Borrow is skipped when slot names home ==="
  setup_fixtures

  # Move the task to home
  mv "$OTHER_PIPE/queue/pending/T-CRIT.json" "$HOME_PIPE/queue/pending/T-CRIT.json"

  # Set the critical slot to point to the task (now in home)
  write_critical "$TMPROOT/home"

  # Run the worker
  local output
  output="$(run_worker)"
  local rc=$?

  # The borrow should NOT have been chosen (slot names home)
  if ! echo "$output" | grep -q "borrowing a tick from"; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL: Test 3 - borrow chosen when slot names home\n  output: %s\n' "$output"
  fi
}

# --- Test 4: Recursion guard prevents nested borrow ---
test_04_recursion_guard() {
  echo "=== Test 4: Recursion guard prevents nested borrow ==="
  setup_fixtures

  # Set the critical slot
  write_critical "$OTHER_REPO"

  # Run the worker with CRITICAL_BORROW_TICKS=1 to simulate being in a borrowed tick
  local output
  output="$(run_worker AGENT_MANAGER_CRITICAL_BORROW_TICK=true)"

  # The borrow should NOT have been chosen (recursion guard)
  if ! echo "$output" | grep -q "borrowing a tick from"; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL: Test 4 - borrow chosen despite recursion guard\n  output: %s\n' "$output"
  fi

  # The log should mention recursion guard
  local log_found=false
  for log_loc in "$TMPROOT/userhome/.local/state/agent-manager/logs/local-worker-test-worker.log"; do
    if [[ -f "$log_loc" ]] && grep -q "recursion guard" "$log_loc"; then
      log_found=true
      break
    fi
  done
  if "$log_found"; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL: Test 4 - recursion guard not logged\n'
  fi
}

# --- Test 5: A blocked critical task elsewhere is not visited ---
test_05_blocked_elsewhere() {
  echo "=== Test 5: A blocked critical task in another project is not visited ==="
  setup_fixtures
  mkdir -p "$OTHER_PIPE/queue/blocked"
  mv "$OTHER_PIPE/queue/pending/T-CRIT.json" "$OTHER_PIPE/queue/blocked/T-CRIT.json"
  write_critical "$OTHER_REPO"
  assert_not_match "Test 5 - no borrow" "borrowing a tick from" "$(run_worker)"
}

# ---------------------------------------------------------------------------
# Run tests
# ---------------------------------------------------------------------------

test_00_only_temp_paths
test_01_borrow_chosen
test_02_skipped_when_empty
test_03_skipped_when_home
test_04_recursion_guard
test_05_blocked_elsewhere

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------

printf '\n=== Test Summary ===\n'
printf 'PASS: %d\n' "$PASS"
printf 'FAIL: %d\n' "$FAIL"

if (( FAIL > 0 )); then
  exit 1
fi
exit 0
