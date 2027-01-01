#!/usr/bin/env bash
# Runs the queue watchdog as a systemd USER service (scripts/systemd/agent-manager-queue-watchdog.service), so the service
# manager starts it again after an unexpected end, including a kill for lack of memory. This is the only script that talks to
# the service manager. Subcommands:
#   start       ask the service manager to start the watchdog; with no user service manager, start it the old way (logged)
#   stop        write the stop marker, then ask the service manager to stop it (scripts/stop.sh calls this first)
#   record-pid  (the unit's ExecStartPost) write the running watchdog's pid to queue-watchdog.pid
#   on-end      (the unit's ExecStopPost) send the owner one message for an unexpected end; nothing after a stop
#   on-failed   (the failure unit, run by the unit's OnFailure) one message when the service manager stops restarting it
set -u
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
UNIT_NAME="agent-manager-queue-watchdog.service"
UNIT_SRC="${REPO_DIR}/scripts/systemd/${UNIT_NAME}"
FAILED_UNIT_NAME="agent-manager-queue-watchdog-failed.service"
FAILED_UNIT_SRC="${REPO_DIR}/scripts/systemd/${FAILED_UNIT_NAME}"
STATE_DIR="${WATCHDOG_STATE_DIR:-${HOME}/.local/state/agent-manager}"
LOG_DIR="${STATE_DIR}/logs"
PID_DIR="${STATE_DIR}/pids"
PIDFILE="${PID_DIR}/queue-watchdog.pid"
LOGFILE="${LOG_DIR}/queue-watchdog.log"
STOP_MARKER="${STATE_DIR}/watchdog-stop-requested"
# Written by a start through the service manager. Without it stop never talks to the service manager, so a stop.sh run with a
# scratch HOME (a test) cannot stop the real watchdog service.
SERVICE_MARKER="${STATE_DIR}/watchdog-service-managed"
ENV_OUT="${STATE_DIR}/watchdog.env"
SYSTEMCTL="${WATCHDOG_SYSTEMCTL:-systemctl}"
UNIT_DEST_DIR="${WATCHDOG_UNIT_DIR:-${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user}"
OLD_WAY_SCRIPT="${WATCHDOG_FALLBACK_SCRIPT:-${SCRIPT_DIR}/queue-watcher.sh}"
NOTIFY_SCRIPT="${WATCHDOG_NOTIFY_SCRIPT:-${REPO_DIR}/src/notify.js}"

log() {
  mkdir -p "$LOG_DIR" 2>/dev/null
  local line
  line="$(printf '[%s] [watchdog-service] %s' "$(date '+%Y-%m-%d %H:%M:%S')" "$*")"
  # Under the unit stdout already is the log file, so writing it there too would double every line.
  if [[ /proc/self/fd/1 -ef "$LOGFILE" ]]; then
    printf '%s\n' "$line"
  else
    printf '%s\n' "$line" | tee -a "$LOGFILE"
  fi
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

# One NAME="value" line in the form both systemd's EnvironmentFile and a shell read back unchanged.
env_line() {
  local value="$2"
  [[ "$value" == *$'\n'* ]] && return 0
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//\$/\\\$}"
  value="${value//\`/\\\`}"
  printf '%s="%s"\n' "$1" "$value"
}

# The unit does not inherit the environment of launch.sh, and the watchdog cannot start without it (orc-common.sh needs
# MODEL_URL; without OLLAMA_URL the lanes it restarts would skip TokenFold). Written readable by the owner only.
write_env_file() {
  local name tmp="${ENV_OUT}.tmp"
  (
    umask 077
    rm -f "$tmp"
    {
      env_line MODEL_URL "${MODEL_URL:-${REPO_DIR}/model.example}"
      env_line HOME_LOGS "${HOME_LOGS:-${LOG_DIR}}"
      env_line PATH "$PATH"
      for name in OLLAMA_URL QUEUE_SNAPSHOT_FILE TOKENFOLD_ASSETS_DIR; do
        if [[ -n "${!name:-}" ]]; then env_line "$name" "${!name}"; fi
      done
      for name in $(compgen -e | grep '^AGENT_MANAGER_' | sort); do
        env_line "$name" "${!name}"
      done
    } > "$tmp"
  ) && mv -f "$tmp" "$ENV_OUT"
}

install_unit() {
  sed -e "s|@REPO@|${REPO_DIR}|g" -e "s|@STATE@|${STATE_DIR}|g" -e "s|@LOG@|${LOGFILE}|g" "$1" > "${UNIT_DEST_DIR}/$2"
}

cmd_start() {
  mkdir -p "$PID_DIR" "$LOG_DIR" || return 1
  if is_running; then
    log "queue watchdog already running (pid $(cat "$PIDFILE")) -- skipping start."
    return 0
  fi
  if ! have_user_manager; then
    rm -f "$STOP_MARKER"
    rm -f "$SERVICE_MARKER"
    nohup bash "$OLD_WAY_SCRIPT" watchdog >> "$LOGFILE" 2>&1 &
    local old_pid=$!
    echo "$old_pid" > "$PIDFILE"
    log "no user service manager here -- started the queue watchdog the old way (pid ${old_pid})."
    return 0
  fi
  if unit_active; then
    : > "$SERVICE_MARKER"
    log "queue watchdog service already active -- skipping start."
    return 0
  fi
  mkdir -p "$UNIT_DEST_DIR" || { log "cannot create ${UNIT_DEST_DIR}"; return 1; }
  install_unit "$UNIT_SRC" "$UNIT_NAME" || { log "cannot install ${UNIT_NAME}"; return 1; }
  install_unit "$FAILED_UNIT_SRC" "$FAILED_UNIT_NAME" || { log "cannot install ${FAILED_UNIT_NAME}"; return 1; }
  write_env_file || { log "cannot write ${ENV_OUT}"; return 1; }
  rm -f "$STOP_MARKER"
  # Before the start: a stop that arrives while the start is still running must reach the service manager.
  : > "$SERVICE_MARKER"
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
  if [[ ! -f "$SERVICE_MARKER" ]]; then
    log "stop requested -- the watchdog was not started as a service, so it is stopped by its pidfile."
    return 0
  fi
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
  local result="${SERVICE_RESULT:-unknown}" status="${EXIT_STATUS:-unknown}" title text
  if [[ "$result" == "success" ]]; then
    title="Queue watchdog ended"
    text="It ended with success and will not be restarted. Log: ${LOGFILE}"
  else
    title="Queue watchdog ended unexpectedly"
    text="Result ${result}, exit status ${status}. The service manager restarts it unless it was stopped by hand or the restart limit is reached. Log: ${LOGFILE}"
  fi
  notify_owner "queue-watchdog-ended-$(date +%s)" "$title" "$text"
}

notify_owner() {
  if node "$NOTIFY_SCRIPT" --level urgent --key "$1" --title "$2" --text "$3" >/dev/null 2>&1; then
    log "owner notified ($1)."
  else
    log "owner notify call failed for $1 -- see the notify log in the pipeline notify folder."
  fi
}

cmd_on_failed() {
  if [[ -f "$STOP_MARKER" ]]; then
    return 0
  fi
  # A service manager that does not know RestartMode=direct runs this on every end; say "stopped for good" only if it did stop.
  local state
  state="$("$SYSTEMCTL" --user show --property=ActiveState --value "$UNIT_NAME" 2>/dev/null)"
  if [[ -n "$state" && "$state" != "failed" ]]; then
    return 0
  fi
  notify_owner "queue-watchdog-start-limit" "Queue watchdog stopped for good" \
    "The service manager is not restarting it any more. Check: systemctl --user status ${UNIT_NAME}"
}

case "${1:-}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  record-pid) cmd_record_pid ;;
  on-end) cmd_on_end ;;
  on-failed) cmd_on_failed ;;
  *) echo "usage: $0 start|stop|record-pid|on-end|on-failed" >&2; exit 2 ;;
esac
