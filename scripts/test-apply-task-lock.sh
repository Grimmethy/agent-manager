#!/usr/bin/env bash
# Checks apply-task.sh's lock contention path. A held apply lock must exit 75 and print the skip line;
# a free lock must keep exit 0. Runs against a temp copy of the script, so no live project or queue is touched.
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'exec 7>&- 2>/dev/null; rm -rf "$TMP"' EXIT
fail=0

mkdir -p "$TMP/scripts" "$TMP/repo/queue/approved" "$TMP/locks"
cp "$REPO/scripts/apply-task.sh" "$REPO/scripts/agent-manager-common.sh" "$TMP/scripts/"
LOCK="$TMP/locks/apply-task.lock"

# Case 1: hold the lock on fd 7 in this shell; the child run opens its own file description and must be refused.
exec 7>"$LOCK"
flock -x 7
out="$(AGENT_MANAGER_REPO_ROOT="$TMP/repo" AGENT_MANAGER_LOCK_DIR="$TMP/locks" bash "$TMP/scripts/apply-task.sh" 2>&1)"
rc=$?
if [[ $rc -eq 75 ]]; then echo "PASS contended exit status is 75"; else echo "FAIL contended exit status is $rc (expected 75)"; fail=1; fi
if [[ "$out" == *"apply skipped"* ]]; then echo "PASS contended run prints the skipped line"; else echo "FAIL contended run did not print the skipped line"; fail=1; fi

# Case 2: release the lock; with nothing approved the pass reports nothing to do and must exit 0.
exec 7>&-
AGENT_MANAGER_REPO_ROOT="$TMP/repo" AGENT_MANAGER_LOCK_DIR="$TMP/locks" bash "$TMP/scripts/apply-task.sh" >/dev/null 2>&1
rc=$?
if [[ $rc -eq 0 ]]; then echo "PASS free-lock run exits 0"; else echo "FAIL free-lock run exit status is $rc (expected 0)"; fail=1; fi

exit $fail
