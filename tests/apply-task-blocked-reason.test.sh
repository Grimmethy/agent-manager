#!/usr/bin/env bash
# Tests for apply-task.sh's stderr capture and blockedReason logic.
# Verifies that:
# 1. Non-transient errors (TypeError, etc.) get captured stderr with exception line first
# 2. Transient git timeouts keep old behavior (generic text)
# 3. No output (SIGKILL-like) keeps generic text
# 4. Success path is unchanged
set -u

TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT

# Create a stub node that prints TypeError and exits 1
cat > "$TEST_DIR/node" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == *"--batch"* ]]; then
  echo '{"results":[{"path":"/fake","succeeded":false,"reason":"fail"}]}'
else
  echo "TypeError: registerTaskSource is not a function" >&2
  exit 1
fi
EOF
chmod +x "$TEST_DIR/node"

# Create a stub node for git timeout case
cat > "$TEST_DIR/node-timeout" <<'EOF'
#!/usr/bin/env bash
echo "fatal: unable to access 'https://github.com/repo.git': Connection timed out" >&2
exit 1
EOF
chmod +x "$TEST_DIR/node-timeout"

# Create a stub node for SIGKILL case (no output, exit 1)
cat > "$TEST_DIR/node-sigkill" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "$TEST_DIR/node-sigkill"

# Create a stub node for success case
cat > "$TEST_DIR/node-success" <<'EOF'
#!/usr/bin/env bash
echo '{"succeeded":true,"reason":"ok"}'
EOF
chmod +x "$TEST_DIR/node-success"

# Setup test fixtures
REPO_DIR="$TEST_DIR/repo"
PIPELINE_DIR="$TEST_DIR/pipeline"
mkdir -p "$REPO_DIR/src" "$PIPELINE_DIR/queue/approved" "$PIPELINE_DIR/queue/blocked" "$PIPELINE_DIR/queue/done"

# Create a minimal apply-task.js that just returns its args
cat > "$REPO_DIR/src/apply-task.js" <<'EOF'
const path = require('path');
const args = process.argv.slice(2);
if (args[0] === '--batch') {
  console.log(JSON.stringify({ results: args.slice(1).map(f => ({ path: f, succeeded: false, reason: 'test-fail' })) }));
} else {
  console.log(JSON.stringify({ succeeded: false, reason: 'test-fail' }));
}
EOF

# Create agent-manager.env in the repo dir
cat > "$REPO_DIR/agent-manager.env" <<EOF
AGENT_MANAGER_REPO_ROOT=$REPO_DIR
AGENT_MANAGER_PIPELINE_DIR=$PIPELINE_DIR
EOF

# Create a fixture task record
cat > "$PIPELINE_DIR/queue/approved/test-task.json" <<'EOF'
{
  "id": "test-task-001",
  "title": "Test Task",
  "status": "approved"
}
EOF

# Helper to run apply-task.sh with the right node stub
run_apply() {
  local node_stub="$1"
  # Run with the stub node first in PATH and env vars set
  PATH="$TEST_DIR:$PATH" AGENT_MANAGER_REGISTER_PATH="" AGENT_MANAGER_REPO_ROOT="$REPO_DIR" AGENT_MANAGER_PIPELINE_DIR="$PIPELINE_DIR" bash scripts/apply-task.sh 2>&1
}

echo "=== Test 1: TypeError should be captured in blockedReason ==="
run_apply "$TEST_DIR/node"
if [[ -f "$PIPELINE_DIR/queue/blocked/test-task-001.json" ]]; then
  echo "✓ Task moved to blocked"
  blocked_reason=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$PIPELINE_DIR/queue/blocked/test-task-001.json','utf8')).blockedReason)")
  if [[ "$blocked_reason" == *"TypeError: registerTaskSource is not a function"* ]]; then
    echo "✓ blockedReason contains TypeError line"
  else
    echo "✗ blockedReason missing TypeError: $blocked_reason"
    exit 1
  fi
  history=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$PIPELINE_DIR/queue/blocked/test-task-001.json','utf8')).history)")
  if [[ "$history" == *"apply-failed"* ]]; then
    echo "✓ apply-failed history entry exists"
  else
    echo "✗ apply-failed history entry missing"
    exit 1
  fi
else
  echo "✗ Task not moved to blocked"
  exit 1
fi

# Reset for next test
rm -rf "$PIPELINE_DIR/queue/blocked"/*
cp "$PIPELINE_DIR/queue/approved/test-task.json" "$PIPELINE_DIR/queue/blocked/" 2>/dev/null || true

echo ""
echo "=== Test 2: Git timeout should keep generic text ==="
run_apply "$TEST_DIR/node-timeout"
if [[ -f "$PIPELINE_DIR/queue/blocked/test-task-001.json" ]]; then
  echo "✓ Task moved to blocked"
  blocked_reason=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$PIPELINE_DIR/queue/blocked/test-task-001.json','utf8')).blockedReason)")
  if [[ "$blocked_reason" == *"transient git timeout"* ]]; then
    echo "✓ blockedReason indicates transient git timeout"
  else
    echo "✗ blockedReason missing transient indicator: $blocked_reason"
    exit 1
  fi
else
  echo "✗ Task not moved to blocked"
  exit 1
fi

# Reset for next test
rm -rf "$PIPELINE_DIR/queue/blocked"/*

echo ""
echo "=== Test 3: SIGKILL (no output) should keep generic text ==="
run_apply "$TEST_DIR/node-sigkill"
if [[ -f "$PIPELINE_DIR/queue/blocked/test-task-001.json" ]]; then
  echo "✓ Task moved to blocked"
  blocked_reason=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$PIPELINE_DIR/queue/blocked/test-task-001.json','utf8')).blockedReason)")
  if [[ "$blocked_reason" == *"likely a SIGKILL"* ]]; then
    echo "✓ blockedReason contains SIGKILL text"
  else
    echo "✗ blockedReason missing SIGKILL text: $blocked_reason"
    exit 1
  fi
else
  echo "✗ Task not moved to blocked"
  exit 1
fi

# Reset for next test
rm -rf "$PIPELINE_DIR/queue/blocked"/*

echo ""
echo "=== Test 4: Success should not create blockedReason ==="
run_apply "$TEST_DIR/node-success"
if [[ -f "$PIPELINE_DIR/queue/done/test-task-001.json" ]]; then
  echo "✓ Task moved to done"
  if node -e "const t=JSON.parse(require('fs').readFileSync('$PIPELINE_DIR/queue/done/test-task-001.json','utf8'));process.exit(t.blockedReason ? 1 : 0)"; then
    echo "✓ No blockedReason in success path"
  else
    echo "✗ blockedReason present in success path"
    exit 1
  fi
  history=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$PIPELINE_DIR/queue/done/test-task-001.json','utf8')).history)")
  if [[ "$history" != *"apply-failed"* ]]; then
    echo "✓ No apply-failed history entry in success path"
  else
    echo "✗ apply-failed history entry present in success path"
    exit 1
  fi
else
  echo "✗ Task not moved to done"
  exit 1
fi

echo ""
echo "All tests passed!"
exit 0
