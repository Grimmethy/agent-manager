#!/usr/bin/env bash
# Simple verification test for cloud_take_premium_review

set -uo pipefail

TEST_DIR="${TEST_DIR:-/tmp/cloud-take-premium-simple-$$}"
mkdir -p "$TEST_DIR"

# Cleanup
trap 'rm -rf "$TEST_DIR"' EXIT

# Create a minimal test
mkdir -p "$TEST_DIR/pipeline/queue/review"
mkdir -p "$TEST_DIR/instances"

# Set environment
export PIPELINE_DIR="$TEST_DIR/pipeline"
export INSTANCES_DIR="$TEST_DIR/instances"
export AGENT_MANAGER_PREMIUM_REACH="true"

# Source just the function definitions (not the full script)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../scripts" && pwd)"

# Extract just the cloud_take_premium_review function
eval "$(sed -n '/^cloud_take_premium_review() {/,/^}/p' "$SCRIPT_DIR/agent-manager-common.sh")"

# Test 1: Verify the function exists and has the right structure
echo "Test 1: Function exists"
if declare -f cloud_take_premium_review > /dev/null; then
  echo "  ✓ PASS"
else
  echo "  ✗ FAIL"
  exit 1
fi

# Test 2: Verify it checks AGENT_MANAGER_PREMIUM_REACH
echo "Test 2: Checks AGENT_MANAGER_PREMIUM_REACH"
AGENT_MANAGER_PREMIUM_REACH="false" cloud_take_premium_review "worker-cloud1" 2>/dev/null
if [[ $? -eq 1 ]]; then
  echo "  ✓ PASS"
else
  echo "  ✗ FAIL"
  exit 1
fi

# Test 3: Verify it returns 1 when no pin file check fails
echo "Test 3: Returns 1 when pin file exists"
mkdir -p "${HOME}/.local/state/agent-manager/pinned-lanes"
echo '{"kind":"drafting"}' > "${HOME}/.local/state/agent-manager/pinned-lanes/worker-cloud1.json"
cloud_take_premium_review "worker-cloud1" 2>/dev/null
if [[ $? -eq 1 ]]; then
  echo "  ✓ PASS"
else
  echo "  ✗ FAIL"
  exit 1
fi
rm -f "${HOME}/.local/state/agent-manager/pinned-lanes/worker-cloud1.json"

echo ""
echo "All basic tests passed"
exit 0
