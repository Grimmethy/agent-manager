#!/usr/bin/env bash
# test_start_singleton_guard.sh -- verifies the singleton start guard works correctly.
#
# Two cases:
#   1. stale_lockfile: lockfile exists but isn't held → second start succeeds
#   2. live_lockfile: lockfile is held by a running process → second start is rejected
#
# Run: bash scripts/test_start_singleton_guard.sh
# Exits 0 only when both cases pass.

set -u

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$here/lib/start-singleton-bg.sh"

TMPDIR_BASE="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_BASE"' EXIT

pass_count=0
fail_count=0

test_stale_lockfile() {
  local work="$TMPDIR_BASE/stale"
  mkdir -p "$work"
  local lockfile="$work/lock" logfile="$work/log"
  
  # Create a stale lockfile (exists but not held)
  touch "$lockfile"
  
  # Start daemon
  start_singleton_bg "$lockfile" "$logfile" tail -f /dev/null
  local pid1=$!
  
  # Verify lockfile is held
  if fuser "$lockfile" >/dev/null 2>&1; then
    echo "PASS: stale: first start acquired lock"
    pass_count=$((pass_count + 1))
  else
    echo "FAIL: stale: first start did not acquire lock" >&2
    fail_count=$((fail_count + 1))
    rm -f "$lockfile" "$logfile"
    return
  fi
  
  # Kill the process holding the lock
  fuser -k "$lockfile" 2>/dev/null || true
  wait "$pid1" 2>/dev/null || true
  
  # Verify lockfile is no longer held
  if ! fuser "$lockfile" >/dev/null 2>&1; then
    echo "PASS: stale: lock released after kill"
    pass_count=$((pass_count + 1))
  else
    echo "FAIL: stale: lock still held after kill" >&2
    fail_count=$((fail_count + 1))
    rm -f "$lockfile" "$logfile"
    return
  fi
  
  # Try to start again - should succeed because lockfile isn't held
  start_singleton_bg "$lockfile" "$logfile" tail -f /dev/null
  local pid2=$!
  
  # Verify lockfile is held again
  if fuser "$lockfile" >/dev/null 2>&1; then
    echo "PASS: stale: second start acquired lock"
    pass_count=$((pass_count + 1))
  else
    echo "FAIL: stale: second start did not acquire lock" >&2
    fail_count=$((fail_count + 1))
    rm -f "$lockfile" "$logfile"
    return
  fi
  
  # Cleanup
  fuser -k "$lockfile" 2>/dev/null || true
  wait "$pid2" 2>/dev/null || true
  rm -f "$lockfile" "$logfile"
}

test_live_lockfile() {
  local work="$TMPDIR_BASE/live"
  mkdir -p "$work"
  local lockfile="$work/lock" logfile="$work/log"
  
  # Start first daemon (holds the lock)
  start_singleton_bg "$lockfile" "$logfile" tail -f /dev/null
  local pid1=$!
  
  # Verify lockfile is held
  if ! fuser "$lockfile" >/dev/null 2>&1; then
    echo "FAIL: live: first start did not acquire lock" >&2
    fail_count=$((fail_count + 1))
    rm -f "$lockfile" "$logfile"
    return
  fi
  
  # Count processes before second start
  local count_before
  count_before=$(pgrep -f "tail -f /dev/null" 2>/dev/null | wc -l)
  
  # Try to start second daemon - should be rejected (lock held)
  start_singleton_bg "$lockfile" "$logfile" tail -f /dev/null
  local pid2=$!
  
  # Wait a moment for any side effects
  wait "$pid2" 2>/dev/null || true
  
  # Count processes after second start
  local count_after
  count_after=$(pgrep -f "tail -f /dev/null" 2>/dev/null | wc -l)
  
  # Verify only one process running (the original)
  if [ "$count_after" -eq "$count_before" ]; then
    echo "PASS: live: second start rejected (no new process)"
    pass_count=$((pass_count + 1))
  else
    echo "FAIL: live: second start created new process (before=$count_before, after=$count_after)" >&2
    fail_count=$((fail_count + 1))
  fi
  
  # Cleanup
  fuser -k "$lockfile" 2>/dev/null || true
  wait "$pid1" 2>/dev/null || true
  rm -f "$lockfile" "$logfile"
}

echo "Running singleton guard tests..."
echo "================================"

test_stale_lockfile
test_live_lockfile

echo "================================"
echo "Results: $pass_count passed, $fail_count failed"

if [ "$fail_count" -gt 0 ]; then
  exit 1
fi
exit 0
