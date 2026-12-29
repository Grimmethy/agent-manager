#!/usr/bin/env bash
# cloud_settle_pin: a failed pin settle returns 0 (the tick goes on) and writes one stderr line naming the instance, the exit code and the CLI's failure text.
# The node CLI is a stub on PATH inside a temp dir; the pin directory is a temp dir too, so no real node or pin state is used.
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/pinned" "$tmp/bin"
export AGENT_MANAGER_PINNED_LANES_DIR="$tmp/pinned"
export PATH="$tmp/bin:$PATH"

source "$repo/scripts/agent-manager-common.sh"

fail=0

# Case 1: the settle fails (exit 1, the CLI's error JSON on stdout).
: > "$tmp/pinned/worker-cloud1.json"
cat > "$tmp/bin/node" <<'EOF'
#!/usr/bin/env bash
echo invoked >> "$PIN_TEST_TMP/invoked"
echo '{"error":"gateway will not stop"}'
exit 1
EOF
chmod +x "$tmp/bin/node"
export PIN_TEST_TMP="$tmp"
err="$tmp/err1"
cloud_settle_pin worker-cloud1 2>"$err"
rc=$?
[[ $rc -eq 0 ]] || { echo "FAIL case 1: cloud_settle_pin returned $rc, want 0"; fail=1; }
grep -q 'pin settle failed for worker-cloud1' "$err" || { echo 'FAIL case 1: no pin settle failed line on stderr'; fail=1; }
grep -q '(exit 1)' "$err" || { echo 'FAIL case 1: exit code missing from stderr'; fail=1; }
grep -q 'gateway will not stop' "$err" || { echo 'FAIL case 1: CLI failure text missing from stderr'; fail=1; }

# Case 2: the settle succeeds (exit 0): returns 0 and writes nothing to stderr.
cat > "$tmp/bin/node" <<'EOF'
#!/usr/bin/env bash
echo invoked >> "$PIN_TEST_TMP/invoked"
echo '{"settled":[]}'
EOF
chmod +x "$tmp/bin/node"
err="$tmp/err2"
cloud_settle_pin worker-cloud1 2>"$err"
rc=$?
[[ $rc -eq 0 ]] || { echo "FAIL case 2: cloud_settle_pin returned $rc, want 0"; fail=1; }
[[ ! -s "$err" ]] || { echo 'FAIL case 2: stderr not empty on success'; fail=1; }

# Case 3: no pin record for the id: returns 0 and node is not invoked.
rm -f "$tmp/pinned/worker-cloud1.json" "$tmp/invoked"
cloud_settle_pin worker-cloud1 2>/dev/null
rc=$?
[[ $rc -eq 0 ]] || { echo "FAIL case 3: cloud_settle_pin returned $rc, want 0"; fail=1; }
[[ ! -e "$tmp/invoked" ]] || { echo 'FAIL case 3: node was invoked with no pin record'; fail=1; }

if [[ $fail -eq 0 ]]; then echo 'PASS cloud-settle-pin'; fi
exit $fail
