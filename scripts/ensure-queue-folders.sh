#!/usr/bin/env bash
# Makes sure a project pipeline's queue/ folder has one subfolder per queue state.
#
# Folder names come from scripts/list-queue-folders.js (one name per line).
#
# Usage: scripts/ensure-queue-folders.sh <pipeline_dir>
#
# - creates only the missing directories <pipeline_dir>/queue/<folder> (mkdir -p)
# - never creates files and never modifies existing files
# - idempotent: a second run exits 0 and changes nothing
# - runs once and exits; it does not loop or re-arm itself
set -euo pipefail

PIPELINE_DIR="${1:?usage: $0 <pipeline_dir>}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
LIST_SCRIPT="$PACKAGE_ROOT/scripts/list-queue-folders.js"
QUEUE_DIR="$PIPELINE_DIR/queue"

if [ ! -f "$LIST_SCRIPT" ]; then
  echo "[ensure-queue-folders] missing $LIST_SCRIPT" >&2
  exit 1
fi

FOLDERS="$(node "$LIST_SCRIPT")"

mkdir -p "$QUEUE_DIR"

count=0
while IFS= read -r folder; do
  [ -n "$folder" ] || continue
  mkdir -p "$QUEUE_DIR/$folder"
  count=$((count + 1))
done <<< "$FOLDERS"

echo "[ensure-queue-folders] ensured $count queue folder(s) under $QUEUE_DIR"
