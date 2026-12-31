#!/usr/bin/env bash
# Runs the queue watchdog as a systemd USER service (scripts/systemd/agent-manager-queue-watchdog.service), so the service
# manager starts it again after an unexpected end, including a kill for lack of memory. This is the only script that talks to
# the service manager. Subcommands:
#   start       ask the service manager to start the watchdog; with no user service manager, start it the old way (logged)
#   stop        write the stop marker, then ask the service manager to stop it (scripts/stop.sh calls this first)
#   record-pid  (the unit's ExecStartPost) write the running watchdog's pid to queue-watchdog.pid
#   on-end      (the unit's ExecStopPost) send the owner one message for an unexpected end; nothing after a stop
set -u
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
UNIT_NAME="agent-manager-queue-watchdog.service"
UNIT_SRC="${REPO_DIR}/scripts/systemd/${UNIT_NAME}"
STATE_DIR="${WATCHDOG_STATE_DIR:-${HOME}/.local/state/agent-manager}"
LOG_DIR="${STATE_DIR}/logs"
PID_DIR="${STATE_DIR}/pids"
PIDFILE="${PID_DIR}/queue-watchdog.pid"
LOGFILE="${LOG_DIR}/queue-watchdog.log"
STOP_MARKER="${STATE_DIR}/watchdog-stop-requested"
SYSTEMCTL="${WATCHDOG_SYSTEMCTL:-systemctl}"
UNIT_DEST_DIR="${WATCHDOG_UNIT_DIR:-${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user}"
OLD_WAY_SCRIPT="${WATCHDOG_FALLBACK_SCRIPT:-${SCRIPT_DIR}/queue-watcher.sh}"
NOTIFY_SCRIPT="${WATCHDOG_NOTIFY_SCRIPT:-${REPO_DIR}/src/notify.js}"

log() {
  mkdir -p "$LOG_DIR" 2>/dev/null
  printf '[%s] [watchdog-service] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" | tee -a "$LOGFILE"
}

# True when the pidfile holds a live process. kill -0 only checks; it sends nothing.
is_running() {
  local pid
  [[ -f "$PIDFILE" ]] || return 1
  pid="$(cat "$PIDFILE" 2>/dev/null)"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}

# A user service manager exists when systemctl is installed and answers for the user instance.
have_user_manager() {
  command -v "$SYSTEMCTL" >/dev/null 2>&1 && "$SYSTEMCTL" --user show-environment >/dev/null 2>&1
}

unit_active() {
  "$SYSTEMCTL" --user is-active --quiet "$UNIT_NAME" 2>/dev/null
}

cmd_start() {
  mkdir -p "$PID_DIR" "$LOG_DIR" || return 1
  if is_running; then
    log "queue watchdog already running (pid $(cat "$PIDFILE")) -- skipping start."
    return 0
  fi
  if ! have_user_manager; then
    rm -f "$STOP_MARKER"
    nohup bash "$OLD_WAY_SCRIPT" watchdog >> "$LOGFILE" 2>&1 &
    local old_pid=$!
    echo "$old_pid" > "$PIDFILE"
    log "no user service manager here -- started the queue watchdog the old way (pid ${old_pid})."
    return 0
  fi
  if unit_active; then
    log "queue watchdog service already active -- skipping start."
    return 0
  fi
  mkdir -p "$UNIT_DEST_DIR" || { log "cannot create ${UNIT_DEST_DIR}"; return 1; }
  sed "s|@REPO@|${REPO_DIR}|g" "$UNIT_SRC" > "${UNIT_DEST_DIR}/${UNIT_NAME}" || { log "cannot install ${UNIT_NAME}"; return 1; }
  rm -f "$STOP_MARKER"
  "$SYSTEMCTL" --user daemon-reload >/dev/null 2>&1 || log "systemctl --user daemon-reload failed; trying the start anyway."
  if "$SYSTEMCTL" --user start "$UNIT_NAME"; then
    log "asked the user service manager to start ${UNIT_NAME}."
    return 0
  fi
  log "the user service manager refused to start ${UNIT_NAME} (see: systemctl --user status ${UNIT_NAME})."
  return 1
}

cmd_stop() {
  mkdir -p "$STATE_DIR" 2>/dev/null
  : > "$STOP_MARKER"
  if ! have_user_manager; then
    log "stop requested -- no user service manager, so the watchdog is stopped by its pidfile."
    return 0
  fi
  if "$SYSTEMCTL" --user stop "$UNIT_NAME" >/dev/null 2>&1; then
    log "asked the user service manager to stop ${UNIT_NAME}."
  else
    log "stop of ${UNIT_NAME} returned non-zero (it may not have been running)."
  fi
  return 0
}

cmd_record_pid() {
  if [[ -z "${MAINPID:-}" || "${MAINPID}" == "0" ]]; then
    return 0
  fi
  mkdir -p "$PID_DIR" && echo "$MAINPID" > "$PIDFILE"
}

cmd_on_end() {
  if [[ -f "$STOP_MARKER" ]]; then
    return 0
  fi
  local result="${SERVICE_RESULT:-unknown}" status="${EXIT_STATUS:-unknown}" key title text
  if [[ "$result" == "start-limit-hit" ]]; then
    key="queue-watchdog-start-limit"
    title="Queue watchdog stopped for good: restart limit reached"
    text="It kept ending unexpectedly and the service manager has stopped restarting it. Check: systemctl --user status ${UNIT_NAME}"
  else
    key="queue-watchdog-ended-$(date +%s)"
    title="Queue watchdog ended unexpectedly; the service manager is restarting it"
    text="Result ${result}, exit status ${status}. Log: ${LOGFILE}"
  fi
  if node "$NOTIFY_SCRIPT" --level urgent --key "$key" --title "$title" --text "$text" >/dev/null 2>&1; then
    log "owner notified (${key})."
  else
    log "owner notify call failed for ${key} -- see the notify log in the pipeline notify folder."
  fi
}

case "${1:-}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  record-pid) cmd_record_pid ;;
  on-end) cmd_on_end ;;
  *) echo "usage: $0 start|stop|record-pid|on-end" >&2; exit 2 ;;
esac
