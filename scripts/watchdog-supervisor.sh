#!/usr/bin/env bash
# watchdog-supervisor.sh -- <command...>
#
# Runs <command...> as the watchdog child and keeps it running. When the child exits on its own (no stop asked for), the owner gets one notifier message and the child is started again at once: no sleep, no retry counter. A stop ends the loop with no restart and no message: either the file ${STATE_DIR}/watchdog-stop-requested exists when the child exits, or TERM/INT reaches this supervisor.
#
# Pid files in ${PID_DIR}:
#   watchdog-supervisor.pid  this supervisor's pid
#   watchdog.pid             the current child's pid
# AGENT_MANAGER_NOTIFIER overrides the notifier command (tests use a recording stand-in). Unset, src/notify.js is used.
set -u
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE_DIR="${HOME}/.local/state/agent-manager"
PID_DIR="${STATE_DIR}/pids"
STOP_FILE="${STATE_DIR}/watchdog-stop-requested"
SUP_PID_FILE="${PID_DIR}/watchdog-supervisor.pid"
CHILD_PID_FILE="${PID_DIR}/watchdog.pid"

if [[ "${1:-}" != "--" || $# -lt 2 ]]; then
  echo "usage: watchdog-supervisor.sh -- <command...>" >&2
  exit 2
fi
shift
CMD=("$@")

mkdir -p "$PID_DIR"
echo "$$" > "$SUP_PID_FILE"

child=""
stopping=0
on_stop() {
  stopping=1
  [[ -n "$child" ]] && kill -TERM "$child" 2>/dev/null
  return 0
}
trap on_stop TERM INT
trap 'rm -f "$SUP_PID_FILE" "$CHILD_PID_FILE"' EXIT

start_child() {
  "${CMD[@]}" &
  child=$!
  echo "$child" > "$CHILD_PID_FILE"
}

notify_owner() {
  local title="$1" text="$2" rc=0
  if [[ -n "${AGENT_MANAGER_NOTIFIER:-}" ]]; then
    "$AGENT_MANAGER_NOTIFIER" --level urgent --key adhoc:watchdog-exit --title "$title" --text "$text" || rc=$?
  else
    node "${REPO_DIR}/src/notify.js" --level urgent --key adhoc:watchdog-exit --title "$title" --text "$text" || rc=$?
  fi
  (( rc == 0 )) || echo "[watchdog-supervisor] owner notifier failed (exit $rc)" >&2
  return 0
}

start_child
while :; do
  rc=0
  wait "$child" || rc=$?
  if (( stopping )); then
    wait "$child" 2>/dev/null
    break
  fi
  if [[ -f "$STOP_FILE" ]]; then
    break
  fi
  notify_owner "Watchdog exited (code ${rc}); restarting it" "domain adhoc, source manual. The watchdog process exited on its own; the supervisor started it again."
  start_child
done
exit 0
