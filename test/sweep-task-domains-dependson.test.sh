#!/usr/bin/env bash
# Fixture test for dependsOn requeue guard in scripts/sweep-task-domains.sh
#
# Builds a temp pipeline directory with a task-domains.json containing the test
# domain. Seeds two blocked tasks:
#   - HELD-1: dependsOn references a missing id (MISSING-9), should stay in
#     queue/blocked/
#   - FREE-1: no dependsOn, valid domain, should move to queue/pending/
#
# Runs scripts/sweep-task-domains.sh against that directory and asserts the
# expected outcome.

set -euo pipefail

# Create a temporary directory that mimics the repo structure.
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT

# Create the fake repo structure: scripts/, src/, projects.json, and a test pipeline.
FAKE_SCRIPTS_DIR="$TEST_DIR/scripts"
FAKE_SRC_DIR="$TEST_DIR/src"
mkdir -p "$FAKE_SCRIPTS_DIR"
mkdir -p "$FAKE_SRC_DIR"

# Create a minimal task-domains-registry.js that returns the "default" domain.
cat > "$FAKE_SRC_DIR/task-domains-registry.js" <<'EOF'
const { getRegisteredSources } = require('./task-source-registry.js');

const ALWAYS_PRESENT = ['default', 'adhoc'];
const DEFAULT_SHAPE = {
  workDirKind: 'repoRoot',
  successCheck: 'git-branch-diff',
};
const DOMAIN_SHAPES = {};

function getStandardDomains() {
  const domains = {};
  for (const name of ALWAYS_PRESENT) {
    domains[name] = DOMAIN_SHAPES[name] || DEFAULT_SHAPE;
  }
  const sources = getRegisteredSources();
  for (const source of sources) {
    const name = source.name;
    if (domains[name]) continue;
    const shape = {
      workDirKind: source.workDirKind || DEFAULT_SHAPE.workDirKind,
      successCheck: source.successCheck || DEFAULT_SHAPE.successCheck,
    };
    if (DOMAIN_SHAPES[name]) {
      Object.assign(shape, DOMAIN_SHAPES[name]);
    }
    domains[name] = shape;
  }
  return domains;
}

module.exports = { getStandardDomains };
EOF

# Create a minimal task-source-registry.js that returns no sources.
cat > "$FAKE_SRC_DIR/task-source-registry.js" <<'EOF'
function getRegisteredSources() {
  return [];
}
function getRegisteredSource(name) {
  return null;
}
module.exports = { getRegisteredSources, getRegisteredSource };
EOF

# Copy the real sweep script into the fake repo.
cp scripts/sweep-task-domains.sh "$FAKE_SCRIPTS_DIR/"

# Create the test pipeline directory structure.
PIPELINE_DIR="$TEST_DIR/test-pipeline"
mkdir -p "$PIPELINE_DIR/queue/blocked"
mkdir -p "$PIPELINE_DIR/queue/pending"

# Write task-domains.json with the "default" domain (always present in standard set).
cat > "$PIPELINE_DIR/task-domains.json" <<'EOF'
{
  "default": {
    "workDirKind": "repoRoot",
    "successCheck": "git-branch-diff"
  }
}
EOF

# Write HELD-1: has dependsOn referencing a missing id.
cat > "$PIPELINE_DIR/queue/blocked/HELD-1.json" <<'EOF'
{
  "id": "HELD-1",
  "title": "Task with unresolved dependsOn",
  "status": "blocked",
  "blockedReason": "Unknown task domain",
  "domain": "default",
  "dependsOn": ["MISSING-9"],
  "hub": "HUB1229"
}
EOF

# Write FREE-1: no dependsOn, valid domain.
cat > "$PIPELINE_DIR/queue/blocked/FREE-1.json" <<'EOF'
{
  "id": "FREE-1",
  "title": "Task without dependsOn",
  "status": "blocked",
  "blockedReason": "Unknown task domain",
  "domain": "default"
}
EOF

# Write projects.json pointing to the test pipeline.
cat > "$TEST_DIR/projects.json" <<EOF
[
  {
    "label": "Test Project",
    "pipelineDir": "$PIPELINE_DIR"
  }
]
EOF

# Run the sweep script from the fake repo.
cd "$TEST_DIR"
OUTPUT="$(bash scripts/sweep-task-domains.sh 2>&1)" || true

echo "=== Sweep output ==="
echo "$OUTPUT"
echo "==================="

# Assert HELD-1 stays in queue/blocked/.
if [[ -f "$PIPELINE_DIR/queue/blocked/HELD-1.json" ]]; then
  echo "ok: HELD-1 stays in queue/blocked/"
else
  echo "FAIL: HELD-1 was moved from queue/blocked/"
  exit 1
fi

# Assert FREE-1 moves to queue/pending/.
if [[ -f "$PIPELINE_DIR/queue/pending/FREE-1.json" ]]; then
  echo "ok: FREE-1 moved to queue/pending/"
else
  echo "FAIL: FREE-1 was not moved to queue/pending/"
  exit 1
fi

# Assert the log line names the task id and unresolved dependsOn id.
if echo "$OUTPUT" | grep -q "HELD-1" && echo "$OUTPUT" | grep -q "MISSING-9"; then
  echo "ok: log line names task id and unresolved dependsOn id"
else
  echo "FAIL: log line does not name task id and unresolved dependsOn id"
  exit 1
fi

echo "All assertions passed."
exit 0
