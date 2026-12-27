#!/usr/bin/env bash
# Test for the blocked-retry drain start in scripts/launch.sh. Uses fakes only: a temporary pipeline dir and a fake node first on PATH.
# It never touches a real queue. Run: bash scripts/launch-blocked-retry-lock.test.sh
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${HERE}/.." && pwd)"
LAUNCH="${HERE}/launch.sh"
fails=0
pass() { printf 'ok - %s\n' "$1"; }
fail() { printf 'not ok - %s\n' "$1"; fails=$((fails + 1)); }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# The drain block exactly as launch.sh has it.
BLOCK="${TMP}/drain-block.sh"
sed -n '/# --- blocked-retry drain (begin) ---/,/# --- blocked-retry drain (end) ---/p' "$LAUNCH" > "$BLOCK"

if [[ -s "$BLOCK" ]]; then pass 'drain block is present in scripts/launch.sh'; else fail 'drain block is present in scripts/launch.sh'; fi

if grep -Fq 'start_singleton_bg "${BLOCKED_RETRY_INSTANCES_DIR}/blocked-retry-drain.lock"' "$BLOCK"; then
  pass 'drain start is wrapped in start_singleton_bg on a lock in the instances dir'
else
  fail 'drain start is wrapped in start_singleton_bg on a lock in the instances dir'
fi

if grep -Fq 'BLOCKED_RETRY_INSTANCES_DIR="${AGENT_MANAGER_PIPELINE_DIR}/instances"' "$BLOCK"; then
  pass 'the lock lives in the pipeline instances dir'
else
  fail 'the lock lives in the pipeline instances dir'
fi

if grep -Fq 'flock -n 9' "${HERE}/lib/start-singleton-bg.sh"; then
  pass 'start_singleton_bg takes a non-blocking flock'
else
  fail 'start_singleton_bg takes a non-blocking flock'
fi

# Fake node: records the run command it was given and the drain args, then holds the lock for a few seconds.
mkdir -p "${TMP}/bin" "${TMP}/project/instances" "${TMP}/logs"
COUNT="${TMP}/count"
LOCK="${TMP}/project/instances/blocked-retry-drain.lock"
cat > "${TMP}/bin/node" <<EOF
#!/usr/bin/env bash
printf '%s|%s\n' "\$AGENT_MANAGER_BLOCKED_RETRY_CMD" "\$*" >> "${COUNT}"
sleep 3
EOF
chmod +x "${TMP}/bin/node"

# Runs the real drain block in a child shell with the fakes in place.
run_block() {
  (
    export PATH="${TMP}/bin:${PATH}"
    export SCRIPT_DIR="$HERE" REPO_DIR="$REPO_DIR" LOG_DIR="${TMP}/logs" AGENT_MANAGER_PIPELINE_DIR="${TMP}/project"
    # shellcheck disable=SC1090
    source "$BLOCK"
  ) >/dev/null 2>&1
}

count_lines() { if [[ -f "$COUNT" ]]; then wc -l < "$COUNT" | tr -d ' '; else echo 0; fi; }

# Test 1: the lock is held by someone else -> the start exits and no drain runs.
exec 8>"$LOCK"
if flock -n 8; then
  run_block
  sleep 1
  if [[ "$(count_lines)" == 0 ]]; then
    pass 'with the lock held, a start runs no drain'
  else
    fail 'with the lock held, a start runs no drain'
  fi
else
  fail 'test could not take the lock itself'
fi
exec 8>&-

# Test 2: a free lock -> one drain starts; a second start while it runs starts no second drain.
run_block
sleep 1
run_block
sleep 4
if [[ "$(count_lines)" == 1 ]]; then
  pass 'a second start while the lock is held starts no second drain'
else
  fail "a second start while the lock is held starts no second drain (runs: $(count_lines))"
fi

# Test 3: the run command is set and is an absolute path to src/reject-retry-check.js.
line="$(head -n 1 "$COUNT" 2>/dev/null)"
cmd="${line%%|*}"
args="${line#*|}"
if [[ "$cmd" == node\ /*/src/reject-retry-check.js ]]; then
  pass 'AGENT_MANAGER_BLOCKED_RETRY_CMD is set to an absolute path to src/reject-retry-check.js'
else
  fail "AGENT_MANAGER_BLOCKED_RETRY_CMD is set to an absolute path to src/reject-retry-check.js (got: $cmd)"
fi
if [[ "$args" == *"--drain "* ]]; then
  pass 'the drain is started with --drain'
else
  fail 'the drain is started with --drain'
fi

exit "$fails"
