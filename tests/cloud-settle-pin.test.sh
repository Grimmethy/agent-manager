#!/usr/bin/env bash
# cloud_settle_pin: a settle that exits 0 returns 0 and writes nothing to stderr; a settle that exits non-zero returns 0 (the lane stays on for the next tick) and writes one stderr line naming the instance, the exit status and the CLI output.
# The node CLI is a stub on PATH in a temp dir; the pin dir is a temp dir, so no real node or pin state is used.
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/pinned" "$tmp/bin"
export AGENT_MANAGER_PINNED_LANES_DIR="$tmp/pinned"
export PATH="$tmp/bin:$PATH"

source "$repo/scripts/agent-manager-common.sh"

fail=0
: > "$tmp/pinned/worker-cloud1.json"

# Case A: settle exits 0.
cat > "$tmp/bin/node" <<'EOF'
#!/usr/bin/env bash
echo '{"settled":[]}'
EOF
chmod +x "$tmp/bin/node"
err="$tmp/errA"
cloud_settle_pin worker-cloud1 2>"$err"
rc=$?
[[ $rc -eq 0 ]] || { echo "FAIL case A: returned $rc, want 0"; fail=1; }
[[ ! -s "$err" ]] || { echo 'FAIL case A: stderr not empty on success'; fail=1; }

# Case B: settle exits 3 with the CLI's error text on stdout.
cat > "$tmp/bin/node" <<'EOF'
#!/usr/bin/env bash
echo '{"error":"gateway will not stop"}'
exit 3
EOF
chmod +x "$tmp/bin/node"
err="$tmp/errB"
cloud_settle_pin worker-cloud1 2>"$err"
rc=$?
[[ $rc -eq 0 ]] || { echo "FAIL case B: returned $rc, want 0"; fail=1; }
grep -q 'pin settle failed for worker-cloud1' "$err" || { echo 'FAIL case B: no pin settle failed line on stderr'; fail=1; }
grep -q '(exit 3)' "$err" || { echo 'FAIL case B: exit status missing from stderr'; fail=1; }
grep -q 'gateway will not stop' "$err" || { echo 'FAIL case B: CLI failure text missing from stderr'; fail=1; }

if [[ $fail -eq 0 ]]; then echo 'PASS cloud-settle-pin'; fi
exit $fail
