#!/usr/bin/env bash
# Tests for scripts/register-project.sh: --pool, AGENT_MANAGER_PROJECTS_JSON and pool preservation.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../scripts/register-project.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

export SECOND_BRAIN_DIR="$TMP/second-brain"
export AGENT_MANAGER_PROJECTS_JSON="$TMP/projects.json"
PJ="$AGENT_MANAGER_PROJECTS_JSON"

fail() { echo "FAIL: $*" >&2; exit 1; }

# pool_state <repo> <true|absent>: exits 0 when the single entry for <repo> matches.
pool_state() {
  python3 -I - "$PJ" "$1" "$2" <<'PY'
import json, sys
path, repo, expect = sys.argv[1:4]
entries = [e for e in json.load(open(path)) if e.get("repoRoot") == repo]
if len(entries) != 1:
    sys.exit(f"expected one entry for {repo}, found {len(entries)}")
e = entries[0]
ok = (e.get("pool") is True) if expect == "true" else ("pool" not in e)
sys.exit(0 if ok else f"pool state mismatch for {repo}: {e}")
PY
}

# run_reg <register args...>: runs the script, dumps its log and fails on non-zero exit.
run_reg() {
  bash "$SCRIPT" "$@" >"$TMP/log" 2>&1 || { cat "$TMP/log" >&2; fail "register-project.sh $* exited non-zero"; }
}

# fresh <label>: new repo and pipeline dirs, and no projects.json yet.
fresh() {
  R="$TMP/repo-$1"
  P="$TMP/pipe-$1"
  mkdir -p "$R" "$P"
  rm -f "$PJ"
}

fresh one
run_reg --pool proj-one "$R" "$P"
pool_state "$R" true || fail "--pool at argv position 1 did not write pool true"

fresh two
run_reg proj-two --pool "$R" "$P"
pool_state "$R" true || fail "--pool at argv position 2 did not write pool true"

fresh three
run_reg proj-three "$R" --pool "$P"
pool_state "$R" true || fail "--pool at argv position 3 did not write pool true"

fresh four
run_reg proj-four "$R" "$P" --pool
pool_state "$R" true || fail "--pool at argv position 4 did not write pool true"

fresh none
run_reg proj-none "$R" "$P"
pool_state "$R" absent || fail "no flag wrote a pool key"

fresh keep
run_reg --pool proj-keep "$R" "$P"
pool_state "$R" true || fail "setup: --pool registration did not write pool true"
run_reg proj-keep "$R" "$P"
pool_state "$R" true || fail "re-registering without --pool dropped an existing pool true"

rc=0
bash "$SCRIPT" --bogus a b c >"$TMP/log" 2>&1 || rc=$?
[ "$rc" -eq 1 ] || fail "--bogus exited $rc, expected 1"
grep -q 'usage:' "$TMP/log" || fail "--bogus did not print the usage line"

echo "register-project-pool: all cases passed"
exit 0
