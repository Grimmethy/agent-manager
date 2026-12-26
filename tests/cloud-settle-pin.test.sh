#!/usr/bin/env bash
# cloud_settle_pin: a failed pin settle must return 0 (the tick goes on) and write one line to stderr naming the
# instance, the exit code and the CLI's failure text, so the tick's log shows why the lane was left on.
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/pinned"
: > "$tmp/pinned/worker-cloud1.json"
export AGENT_MANAGER_PINNED_LANES_DIR="$tmp/pinned"

source "$repo/scripts/agent-manager-common.sh"

# Stub the CLI: a settle that cannot stop the gateway.
node() { echo 'gateway will not stop'; return 1; }

err="$tmp/err"
cloud_settle_pin worker-cloud1 2>"$err"
rc=$?

fail=0
[[ $rc -eq 0 ]] || { echo "FAIL: cloud_settle_pin returned $rc, want 0"; fail=1; }
grep -q 'pin settle failed for worker-cloud1' "$err" || { echo 'FAIL: no pin settle failed line on stderr'; fail=1; }
grep -q 'gateway will not stop' "$err" || { echo 'FAIL: CLI failure text missing from stderr'; fail=1; }
grep -q '(exit 1)' "$err" || { echo 'FAIL: exit code missing from stderr'; fail=1; }

if [[ $fail -eq 0 ]]; then echo 'PASS cloud-settle-pin'; fi
exit $fail
