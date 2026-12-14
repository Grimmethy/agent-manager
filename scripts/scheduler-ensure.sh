#!/usr/bin/env bash
# scheduler-ensure.sh -- start the scheduler worker (src/scheduler.js) when a pipeline is running here and no scheduler is.
#
# Called by scripts/run-plugin-watchdog-scripts.sh on each watchdog tick (which is also what starts it again after it died or left to load new
# code). One copy at a time: start_singleton_bg holds a kernel lock for as long as the scheduler lives, so a second start does nothing.
# It does nothing when: AGENT_MANAGER_SCHEDULER=off; the pipeline-stopped marker exists; or no watchdog runs under this HOME (a test run or a
# hand run of the helper must not start a real scheduler). Always exits 0.
set -u
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="${HOME}/.local/state/agent-manager"
PID_DIR="${STATE_DIR}/pids"
LOG_DIR="${STATE_DIR}/scheduler-logs"

[[ "${AGENT_MANAGER_SCHEDULER:-on}" == "off" ]] && exit 0
[[ -e "${STATE_DIR}/pipeline-stopped" ]] && exit 0
watchdog_pid="$(cat "${PID_DIR}/queue-watchdog.pid" 2>/dev/null || true)"
[[ -n "$watchdog_pid" && -d "/proc/${watchdog_pid}" ]] || exit 0

mkdir -p "$LOG_DIR" 2>/dev/null || exit 0
. "${SCRIPT_DIR}/lib/start-singleton-bg.sh"
start_singleton_bg "${PID_DIR}/scheduler.lock" "${LOG_DIR}/scheduler.log" node "${SCRIPT_DIR}/../src/scheduler.js"
# Then the watchdog's own look at it: overdue and twice-failed jobs, refused entries, a scheduler that stays down (src/schedule-watch.js).
start_singleton_bg "${PID_DIR}/schedule-watch.lock" "${LOG_DIR}/watch.log" node "${SCRIPT_DIR}/../src/schedule-watch.js"
exit 0
