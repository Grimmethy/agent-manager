#!/usr/bin/env bash
# sweep-durations.sh -- record how long each script the watchdog runs takes, so the slow ones can be found.
#
# Why (2026-12-14, measured live): one pass of queue-watcher.sh took over an hour and nothing said which sweep was slow; the 12 and 13 minute ones were found by hand from ps.
#
# Usage: source this file in queue-watcher.sh after PACKAGE_SRC_DIR and HOME_LOGS are set.
#   - it defines a `node` function: a call `node "$PACKAGE_SRC_DIR/<name>.js" ...` runs the real node with the same arguments, stdin, stdout and exit status, and
#     afterwards writes one line "<UTC time> <seconds> exit=<code>" to $HOME_LOGS/sweep-duration/<name>.txt (the last run of that script; a file per script, so the folder
#     never grows) and one "[watchdog] sweep <name> took <n>s (exit <code>)" line to stderr;
#   - any other node call (node -e ..., a script outside PACKAGE_SRC_DIR) is passed through untouched;
#   - find the slow ones with: sort -k2 -n -r $HOME_LOGS/sweep-duration/*.txt (or: head -n1 on each file).
# Not covered: scripts started detached under a lock (start_singleton_bg, pool sweeps) never delay a pass, so they are not timed here.

node() {
  local script="${1:-}" start end rc name dir
  case "$script" in
    "${PACKAGE_SRC_DIR:-/nonexistent}"/*.js) ;;
    *) command node "$@"; return $? ;;
  esac
  start=$(date +%s)
  command node "$@"
  rc=$?
  end=$(date +%s)
  name="$(basename "$script" .js)"
  dir="${HOME_LOGS:-/tmp}/sweep-duration"
  mkdir -p "$dir" 2>/dev/null || true
  printf '%s %d exit=%d\n' "$(date -u '+%FT%TZ')" "$((end - start))" "$rc" > "$dir/$name.txt" 2>/dev/null || true
  printf '[watchdog] sweep %s took %ds (exit %d)\n' "$name" "$((end - start))" "$rc" >&2
  return "$rc"
}
