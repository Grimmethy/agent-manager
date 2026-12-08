#!/usr/bin/env bash
# queue-folders.test.sh -- fixture tests for queue folder provisioning and the approved-record writer.
#
# Uses temp dirs only. The package is copied into a temp root so register-project.sh's
# projects.json write never touches the real checkout. gh is stubbed on PATH (no network).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

TMPROOT="$(mktemp -d)"
trap 'rm -rf "$TMPROOT"' EXIT

FAILURES=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAILURES=$((FAILURES + 1)); }

PKG="$TMPROOT/pkg"
mkdir -p "$PKG"
cp -R "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$PKG/"
chmod +x "$PKG"/scripts/*.sh

# Stub gh: succeeds without touching the network.
BIN="$TMPROOT/bin"
mkdir -p "$BIN"
printf '#!/usr/bin/env bash\nexit 0\n' > "$BIN/gh"
chmod +x "$BIN/gh"
export PATH="$BIN:$PATH"

export AGENT_MANAGER_PLUGIN_PROJECTS_BASE="$TMPROOT/projects-base"
export SECOND_BRAIN_DIR="$TMPROOT/second-brain"
mkdir -p "$AGENT_MANAGER_PLUGIN_PROJECTS_BASE" "$SECOND_BRAIN_DIR"

# --- 1. register-project.sh leaves every queue folder from the list module ---
REPO_DIR="$TMPROOT/repo"
PIPE="$TMPROOT/pipe-register"
mkdir -p "$REPO_DIR" "$PIPE"
if bash "$PKG/scripts/register-project.sh" fixture-register "$REPO_DIR" "$PIPE" > "$TMPROOT/register.log" 2>&1; then
  FOLDERS="$(node "$PKG/scripts/list-queue-folders.js")"
  count=0
  missing=0
  while IFS= read -r folder; do
    [ -n "$folder" ] || continue
    count=$((count + 1))
    [ -d "$PIPE/queue/$folder" ] || missing=$((missing + 1))
  done <<< "$FOLDERS"
  if [ "$count" -gt 0 ] && [ "$missing" -eq 0 ]; then
    pass "register-project.sh created all $count queue folders"
  else
    fail "register-project.sh left $missing of $count queue folders missing"
  fi
else
  cat "$TMPROOT/register.log"
  fail "register-project.sh exited non-zero"
fi

# --- 2. approved-record writer places a record into a pipeline with no queue/ dir ---
PIPE2="$TMPROOT/pipe-writer"
mkdir -p "$PIPE2"
REC="$TMPROOT/record.json"
printf '%s\n' '{"id":"fixture-approved-1","status":"approved","history":[]}' > "$REC"
if (cd "$PIPE2" && node "$PKG/scripts/carry-task.js" place "$REC") > "$TMPROOT/place.log" 2>&1 && [ -f "$PIPE2/queue/approved/fixture-approved-1.json" ]; then
  pass "carry-task.js place wrote queue/approved/ into a pipeline with no queue/ dir"
else
  cat "$TMPROOT/place.log"
  fail "carry-task.js place did not create queue/approved/fixture-approved-1.json"
fi

if [ "$FAILURES" -ne 0 ]; then
  echo "$FAILURES failure(s)"
  exit 1
fi
echo "all queue-folder tests passed"
