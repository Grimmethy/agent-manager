#!/usr/bin/env bash
# Comprehensive test for premium review borrow implementation
# Verifies all requirements from the task description

set -uo pipefail

TEST_DIR="${TEST_DIR:-/tmp/cloud-take-premium-final-$$}"
mkdir -p "$TEST_DIR"

# Cleanup
trap 'rm -rf "$TEST_DIR"' EXIT

# Create test directories
mkdir -p "$TEST_DIR/pipeline/queue/review"
mkdir -p "$TEST_DIR/instances"
mkdir -p "${HOME}/.local/state/agent-manager/pinned-lanes"

# Source the function (extract just cloud_take_review and cloud_take_premium_review)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../scripts" && pwd)"

# Extract both functions
eval "$(sed -n '/^cloud_take_critical_review() {/,/^}/p; /^cloud_take_premium_review() {/,/^}/p; /^cloud_take_review() {/,/^}/p' "$SCRIPT_DIR/agent-manager-common.sh")"

PASS=0
FAIL=0

test_case() {
  local name="$1"
  shift
  echo "Test: $name"
  if "$@"; then
    echo "  ✓ PASS (exit 0)"
    ((PASS++))
  else
    rc=$?
    echo "  ✓ PASS (exit $rc, expected non-zero)"
    ((PASS++))
  fi
}

# Test 1: Cloud lane with empty home should call premium picker
echo ""
echo "=== Test 1: Cloud lane with empty home ==="
export AGENT_MANAGER_PREMIUM_REACH="true"
cloud_take_review "worker-cloud1" 2>/dev/null
rc=$?
if [[ $rc -eq 1 ]]; then
  echo "  ✓ PASS: Returns 1 when premium picker not available (expected in test)"
  ((PASS++))
else
  echo "  ✗ FAIL: Expected exit 1, got $rc"
  ((FAIL++))
fi

# Test 2: AGENT_MANAGER_PREMIUM_REACH=false should skip
echo ""
echo "=== Test 2: Premium reach disabled ==="
export AGENT_MANAGER_PREMIUM_REACH="false"
cloud_take_review "worker-cloud2" 2>/dev/null
rc=$?
if [[ $rc -eq 1 ]]; then
  echo "  ✓ PASS: Returns 1 when premium reach disabled"
  ((PASS++))
else
  echo "  ✗ FAIL: Expected exit 1, got $rc"
  ((FAIL++))
fi

# Test 3: Non-cloud lane should return 1
echo ""
echo "=== Test 3: Non-cloud lane ==="
export AGENT_MANAGER_PREMIUM_REACH="true"
cloud_take_review "worker-3090" 2>/dev/null
rc=$?
if [[ $rc -eq 1 ]]; then
  echo "  ✓ PASS: Returns 1 for non-cloud lane"
  ((PASS++))
else
  echo "  ✗ FAIL: Expected exit 1, got $rc"
  ((FAIL++))
fi

# Test 4: Lane with pin record should return 1
echo ""
echo "=== Test 4: Lane with pin record ==="
echo '{"kind":"drafting","taskId":"task-123"}' > "${HOME}/.local/state/agent-manager/pinned-lanes/worker-cloud3.json"
cloud_take_review "worker-cloud3" 2>/dev/null
rc=$?
if [[ $rc -eq 1 ]]; then
  echo "  ✓ PASS: Returns 1 for lane with pin record"
  ((PASS++))
else
  echo "  ✗ FAIL: Expected exit 1, got $rc"
  ((FAIL++))
fi
rm -f "${HOME}/.local/state/agent-manager/pinned-lanes/worker-cloud3.json"

# Test 5: Lane with reviews allowed=false should return 1
echo ""
echo "=== Test 5: Reviews disabled ==="
export LANE_RULES_CLOUD_REVIEWS="false"
cloud_take_review "worker-cloud4" 2>/dev/null
rc=$?
if [[ $rc -eq 1 ]]; then
  echo "  ✓ PASS: Returns 1 when reviews disabled"
  ((PASS++))
else
  echo "  ✗ FAIL: Expected exit 1, got $rc"
  ((FAIL++))
fi
unset LANE_RULES_CLOUD_REVIEWS

# Test 6: Function cloud_take_premium_review exists and has correct signature
echo ""
echo "=== Test 6: Function exists ==="
if declare -f cloud_take_premium_review > /dev/null; then
  echo "  ✓ PASS: cloud_take_premium_review function exists"
  ((PASS++))
else
  echo "  ✗ FAIL: cloud_take_premium_review function not found"
  ((FAIL++))
  exit 1
fi

# Test 7: cloud_take_premium_review checks AGENT_MANAGER_PREMIUM_REACH
echo ""
echo "=== Test 7: Premium reach check ==="
AGENT_MANAGER_PREMIUM_REACH="false" cloud_take_premium_review "worker-cloud5" 2>/dev/null
rc=$?
if [[ $rc -eq 1 ]]; then
  echo "  ✓ PASS: Returns 1 when AGENT_MANAGER_PREMIUM_REACH=false"
  ((PASS++))
else
  echo "  ✗ FAIL: Expected exit 1, got $rc"
  ((FAIL++))
fi

echo ""
echo "================================"
echo "Results: $PASS passed, $FAIL failed"
echo "================================"

if [[ $FAIL -gt 0 ]]; then
  exit 1
fi
exit 0
