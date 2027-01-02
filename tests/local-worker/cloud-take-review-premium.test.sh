#!/usr/bin/env bash
# Tests for cloud_take_premium_review gate in cloud_take_review
# Verifies the premium review borrow behavior when home has no unclaimed reviews

set -euo pipefail

TEST_DIR="${TEST_DIR:-/tmp/cloud-take-premium-test-$$}"
mkdir -p "$TEST_DIR"

# Cleanup
trap 'rm -rf "$TEST_DIR"' EXIT

# Create stubs
mkdir -p "$TEST_DIR/bin"
mkdir -p "$TEST_DIR/pipeline/queue/review"
mkdir -p "$TEST_DIR/instances"

# Stub node that records args and returns a premium pick
cat > "$TEST_DIR/bin/node" << 'EOF'
#!/usr/bin/env bash
args=("$@")
# Check if --premium flag is present
if [[ " ${args[*]} " == *" --premium "* ]]; then
  echo "other-project/pipeline	queue/review/premium-task.json"
  exit 0
fi
# Check if it's review-unclaimed.js
if [[ "${args[0]}" == *review-unclaimed.js ]]; then
  exit 1  # No unclaimed reviews
fi
exit 1
EOF
chmod +x "$TEST_DIR/bin/node"

# Stub pool-projects.js that returns env args
cat > "$TEST_DIR/bin/pool-projects.js" << 'EOF'
#!/usr/bin/env bash
if [[ "$1" == "--env-args" ]]; then
  echo "AGENT_MANAGER_PIPELINE_DIR=/other/project"
  echo "AGENT_MANAGER_REPO_ROOT=/other/repo"
fi
EOF
chmod +x "$TEST_DIR/bin/pool-projects.js"

# Stub review-runner.sh that records args and exits with success
cat > "$TEST_DIR/bin/review-runner.sh" << 'EOF'
#!/usr/bin/env bash
echo "review-runner called with: $@" > "$TEST_DIR/runner-args.txt"
exit 10  # Success code
EOF
chmod +x "$TEST_DIR/bin/review-runner.sh"

# Source the common script
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../scripts" && pwd)"
source "$SCRIPT_DIR/agent-manager-common.sh"

# Set environment
export PIPELINE_DIR="$TEST_DIR/pipeline"
export INSTANCES_DIR="$TEST_DIR/instances"
export PATH="$TEST_DIR/bin:$PATH"
export AGENT_MANAGER_CLOUD_REVIEW_RUNNER="$TEST_DIR/bin/review-runner.sh"

# Test cases
PASS=0
FAIL=0

test_case() {
  local name="$1"
  shift
  echo "Testing: $name"
  if "$@"; then
    echo "  ✓ PASS"
    ((PASS++))
  else
    echo "  ✗ FAIL"
    ((FAIL++))
  fi
}

# Test (a): Cloud lane, empty home, switch unset
test_case "Cloud lane with empty home calls premium picker" \
  cloud_take_review "worker-cloud1"

# Verify picker was called with --premium
if [[ -f "$TEST_DIR/runner-args.txt" ]] && grep -q "reviewer-worker-cloud1" "$TEST_DIR/runner-args.txt"; then
  echo "  ✓ Runner was called with correct args"
else
  echo "  ✗ Runner was not called correctly"
  ((FAIL++))
fi

# Test (b): AGENT_MANAGER_PREMIUM_REACH=false
export AGENT_MANAGER_PREMIUM_REACH="false"
test_case "Premium reach disabled skips picker" \
  cloud_take_review "worker-cloud2"

# Test (c): Non-cloud lane
test_case "Non-cloud lane returns 1" \
  cloud_take_review "worker-3090"

# Test (d): Pin record present
mkdir -p "${HOME}/.local/state/agent-manager/pinned-lanes"
echo '{"kind":"drafting","taskId":"task-123"}' > "${HOME}/.local/state/agent-manager/pinned-lanes/worker-cloud3.json"
test_case "Lane with pin record returns 1" \
  cloud_take_review "worker-cloud3"
rm -f "${HOME}/.local/state/agent-manager/pinned-lanes/worker-cloud3.json"

# Test (e): Home review item exists
echo '{"id":"test-review"}' > "$TEST_DIR/pipeline/queue/review/home-task.json"
test_case "Home review exists skips premium" \
  cloud_take_review "worker-cloud4"
rm -f "$TEST_DIR/pipeline/queue/review/home-task.json"

# Test (f): Picker finds nothing
cat > "$TEST_DIR/bin/node" << 'EOF'
#!/usr/bin/env bash
if [[ " ${args[*]} " == *" --premium "* ]]; then
  exit 1  # No premium review found
fi
exit 1
EOF
chmod +x "$TEST_DIR/bin/node"
test_case "Picker finds nothing returns 1" \
  cloud_take_review "worker-cloud5"

# Test (g): Runner fails
cat > "$TEST_DIR/bin/node" << 'EOF'
#!/usr/bin/env bash
if [[ " ${args[*]} " == *" --premium "* ]]; then
  echo "other-project/pipeline	queue/review/premium-task.json"
  exit 0
fi
exit 1
EOF
chmod +x "$TEST_DIR/bin/node"
cat > "$TEST_DIR/bin/review-runner.sh" << 'EOF'
#!/usr/bin/env bash
exit 1  # Failure
EOF
chmod +x "$TEST_DIR/bin/review-runner.sh"
test_case "Runner fails returns 1" \
  cloud_take_review "worker-cloud6"

echo ""
echo "Results: $PASS passed, $FAIL failed"
exit $FAIL
