#!/usr/bin/env bash
# bg-priority.sh -- background-priority prefix helper.
#
# This file is SOURCED, not executed. Load it from the repo root with:
#   . scripts/lib/bg-priority.sh
# Do not add global shell options (set -e, set -u) here: they would leak into
# the sourcing script.
#
# bg_priority_prefix prints, as space-separated words on stdout:
#   nice -n 19   when nice is on PATH
#   ionice -c3   when ionice is on PATH
# If neither tool exists it prints nothing on stdout, writes one line to stderr,
# and still returns 0 so a caller running under set -e is never failed.
#
# NOTE: ionice -c3 (idle I/O class) only takes effect under the BFQ or CFQ I/O
# schedulers. Under other schedulers it is a no-op.

bg_priority_prefix() {
  local words=""
  if command -v nice >/dev/null 2>&1; then
    words="nice -n 19"
  fi
  if command -v ionice >/dev/null 2>&1; then
    words="${words:+$words }ionice -c3"
  fi
  if [ -n "$words" ]; then
    printf '%s\n' "$words"
  else
    echo "bg-priority: background priority unavailable (no nice or ionice on PATH)" >&2
  fi
  return 0
}
