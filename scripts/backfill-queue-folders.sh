#!/usr/bin/env bash
# One-time backfill: make sure every registered project pipeline has its queue/ state folders.
#
# Reads $PACKAGE_ROOT/projects.json (a top-level JSON array) and calls
# scripts/ensure-queue-folders.sh on the pipelineDir of each entry.
# Entries whose pipelineDir does not exist are reported and skipped.
#
# Usage: PACKAGE_ROOT=/path/to/agent-manager bash scripts/backfill-queue-folders.sh
#
# Run by hand, once. It is not scheduled or polled.
set -euo pipefail

: "${PACKAGE_ROOT:?PACKAGE_ROOT must be set to the agent-manager checkout}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REGISTRY="$PACKAGE_ROOT/projects.json"
HELPER="$SCRIPT_DIR/ensure-queue-folders.sh"

if [ ! -f "$REGISTRY" ]; then
  echo "[backfill-queue-folders] missing registry: $REGISTRY" >&2
  exit 1
fi
if [ ! -f "$HELPER" ]; then
  echo "[backfill-queue-folders] missing helper: $HELPER" >&2
  exit 1
fi

# Parse with node (already required by the helper) rather than grep/sed.
DIRS="$(node -e 'const fs = require("fs"); const list = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); if (!Array.isArray(list)) { throw new Error("projects.json is not a JSON array"); } for (const e of list) { if (e && typeof e.pipelineDir === "string" && e.pipelineDir) { console.log(e.pipelineDir); } }' "$REGISTRY")"

processed=0
skipped=0
failed=0
while IFS= read -r dir; do
  [ -n "$dir" ] || continue
  if [ ! -d "$dir" ]; then
    echo "SKIP (missing pipelineDir): $dir"
    skipped=$((skipped + 1))
    continue
  fi
  processed=$((processed + 1))
  if ! bash "$HELPER" "$dir"; then
    echo "FAILED: $dir" >&2
    failed=$((failed + 1))
  fi
done <<< "$DIRS"

echo "[backfill-queue-folders] processed=$processed skipped=$skipped failed=$failed"

if [ "$failed" -gt 0 ]; then
  exit 1
fi
exit 0
