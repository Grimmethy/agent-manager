#!/usr/bin/env bash
# dead-process-loop.sh -- dead-process detection and restart on its own tick, not behind the sweeps.
#
# Why (2026-12-14, measured live): queue-watcher.sh ran this once per pass of its main loop, after which every sweep ran one after another. One pass took over an hour on a busy
# disk, so a dead lane stayed dead for all of it. The detection logic is unchanged (src/dead-process-check.js decides, this file kills and relaunches).
#
# Record format (one pass): the checker runs ONCE per pass. One inline node call (the parser) turns its newline-delimited JSON into NUL-terminated
# fields, written to a temp file and read back with IFS= read -r -d ''. Per action, in this order:
#   status (ok|invalid), kind, instanceId, pid, heartbeat, reason, script, pidfileName, argCount, then argCount args,
#   envCount, then envCount KEY=VALUE pairs (the lane env a restart needs, e.g. worker-p40's OLLAMA_URL).
# For an invalid line, status=invalid and the next field is the raw text, truncated to 200 characters with NULs removed.
# Pid check: a kill-orphan, restart or restart-after-kill action whose pid does not match ^[1-9][0-9]*$ is logged and skipped, never killed.
# A flag action is logged whatever its pid. start-missing carries no pid by design and is not gated.
# A checker or parser that exits non-zero, or a truncated record, fails closed: no action this pass.
#
# Usage: start_dead_process_loop PARENT_PID
#   - needs SCRIPT_DIR, PACKAGE_SRC_DIR, PID_DIR, LOG_DIR and HOME_LOGS set by the caller (queue-watcher.sh sets them);
#   - runs dead_process_pass now and then every ORC_TICK_SECS (60), whatever the caller is doing; sets DEAD_PROCESS_LOOP_PID;
#   - one pass at a time: the next tick starts only after the last pass ended;
#   - the loop ends by itself when PARENT_PID is gone, so a killed watchdog leaves nothing running for longer than a tick.

# Fields of the record read by read_dead_process_record (globals, set per record).
rec_status=''; rec_raw=''; rec_kind=''; rec_instance=''; rec_pid=''; rec_heartbeat=''; rec_reason=''
rec_script=''; rec_pidfile=''; rec_argcount=''; rec_envcount=''
rec_args=(); rec_env=()

# Flag dedup (file scope, lives for the whole watchdog process): instance id -> last logged `pid|heartbeat`. A flag line is printed only when this value changes.
declare -A dead_flag_seen

# Reads one record from fd 3. Returns 0 for a record, 1 at a clean end of input, 2 for a truncated or malformed record (fail closed).
read_dead_process_record() {
  local i a
  rec_args=(); rec_env=()
  IFS= read -r -d '' -u 3 rec_status || return 1
  if [[ "$rec_status" == "invalid" ]]; then
    IFS= read -r -d '' -u 3 rec_raw || return 2
    return 0
  fi
  [[ "$rec_status" == "ok" ]] || return 2
  IFS= read -r -d '' -u 3 rec_kind || return 2
  IFS= read -r -d '' -u 3 rec_instance || return 2
  IFS= read -r -d '' -u 3 rec_pid || return 2
  IFS= read -r -d '' -u 3 rec_heartbeat || return 2
  IFS= read -r -d '' -u 3 rec_reason || return 2
  IFS= read -r -d '' -u 3 rec_script || return 2
  IFS= read -r -d '' -u 3 rec_pidfile || return 2
  IFS= read -r -d '' -u 3 rec_argcount || return 2
  [[ "$rec_argcount" =~ ^[0-9]+$ ]] || return 2
  for (( i = 0; i < rec_argcount; i++ )); do
    IFS= read -r -d '' -u 3 a || return 2
    rec_args+=("$a")
  done
  IFS= read -r -d '' -u 3 rec_envcount || return 2
  [[ "$rec_envcount" =~ ^[0-9]+$ ]] || return 2
  for (( i = 0; i < rec_envcount; i++ )); do
    IFS= read -r -d '' -u 3 a || return 2
    rec_env+=("$a")
  done
  return 0
}

# Acts on one record already read by read_dead_process_record. Every skip returns 0 so the pass goes on to the next record.
process_dead_process_record() {
  if [[ "$rec_status" == "invalid" ]]; then
    printf '[watchdog] skipped invalid dead-process record: %s\n' "$rec_raw" >&2
    return 0
  fi

  local action_kind="$rec_kind" action_instance="$rec_instance" action_pid="$rec_pid" action_reason="$rec_reason"
  local action_script="$rec_script" action_pidfile_name="$rec_pidfile"
  local action_args=("${rec_args[@]}") action_env_pairs=("${rec_env[@]}")

  if [[ "$action_kind" == "flag" ]]; then
    # Logged once per instance, pid and heartbeat: a repeat of the same dead instance is silent, a changed heartbeat logs again.
    # An empty instance id cannot be a map key, so it is logged as before.
    local flag_val="${action_pid}|${rec_heartbeat}"
    if [[ -n "$action_instance" && "${dead_flag_seen[$action_instance]-}" == "$flag_val" ]]; then
      return 0
    fi
    printf '[watchdog] %s looks dead (%s) but no restart rule matches -- flagging only.\n' "$action_instance" "$action_reason" >&2
    if [[ -n "$action_instance" ]]; then
      dead_flag_seen[$action_instance]="$flag_val"
    fi
    return 0
  fi

  # Pid gate: a bad pid never reaches a kill or a spawn. start-missing has no pid by design, so it is not gated.
  case "$action_kind" in
    kill-orphan|restart|restart-after-kill)
      if ! [[ "$action_pid" =~ ^[1-9][0-9]*$ ]]; then
        printf '[watchdog] skipped %s action for %s: pid %q is not a positive integer.\n' "$action_kind" "$action_instance" "$action_pid" >&2
        return 0
      fi
      ;;
  esac

  # kill-orphan (2026-08-24, pipeline hardening): dead-process-check.js's own
  # findOrphanedModelCallProcesses() -- a `node local-draft.js` reparented to pid 1
  # (its real daemon parent confirmed gone) still holding real resources (the GPU
  # single-flight lock, most critically) with nothing left waiting on its result.
  # No script/pidfileName fields on this action kind at all -- just kill and move on,
  # never fall through to the restart logic below which expects those fields.
  if [[ "$action_kind" == "kill-orphan" ]]; then
    kill -9 "$action_pid" 2>/dev/null
    printf '[watchdog] killed orphaned model-call process pid %s (%s)\n' "$action_pid" "$action_reason" >&2
    return 0
  fi

  # Only these kinds spawn a daemon; they share one kill-check, pidfile and start path.
  case "$action_kind" in
    restart|restart-after-kill|start-missing) ;;
    *) return 0 ;;
  esac

  # env (2026-09-07, Grimmethy: "the p40 has 2 tasks running on it and the gtx is
  # idle" -- root-caused live to THIS restart path: worker-p40/worker-reasoning-p40
  # need the OLLAMA_URL/LOCAL_MODEL env launch.sh's own start_bg() wraps them in
  # (routes to the P40 passthrough VM's own Ollama instead of the host's), but this
  # restart path used to spawn a bare `bash local-worker.sh <id>` with none of that --
  # confirmed live: a watchdog-restarted worker-p40 silently fell back to the HOST's
  # model, fighting worker-1/reviewer for the host GPU's lock instead of ever
  # touching the P40 again. dead-process-check.js's restartTargetFor() includes
  # this lane's own env when applicable (empty for every other instance). Read from
  # the record as KEY=VALUE pairs, so it becomes a plain `env` prefix below.

  if [[ "$action_kind" == "restart-after-kill" ]]; then
    # Last-moment recheck: dead-process-check.js decided this instance was dead,
    # but a manual restart (launch.sh / stop.sh / agent-manager) may have raced in
    # between that decision and this spawn. If the pidfile now holds a live pid,
    # someone already restarted it -- skip to avoid a duplicate.
    if [[ -n "$action_pidfile_name" && -f "$PID_DIR/$action_pidfile_name" ]]; then
      _recheck_pid="$(cat "$PID_DIR/$action_pidfile_name" 2>/dev/null)"
      if [[ -n "$_recheck_pid" ]] && kill -0 "$_recheck_pid" 2>/dev/null; then
        printf '[watchdog] %s pidfile held by live pid %s -- skipping restart (manual restart raced in)\n' \
          "$action_instance" "$_recheck_pid" >&2
        return 0
      fi
    fi

    kill -9 "$action_pid" 2>/dev/null    # zombie: the pid is still real and running (that's the whole problem) -- force-kill before restarting, or it keeps squatting the drafting claim/heartbeat file identity alongside the fresh replacement.

    # Verify the kill actually took before spawning a replacement -- confirmed live
    # 2026-08-26/27: a real duplicate worker-1 (spawned right here, believing the
    # original was a zombie) survived alongside its supposedly-killed predecessor
    # for over an hour, completely undetected, because this line never checked
    # whether action_pid actually died before moving on. Doubled GPU contention
    # from the two lanes independently drafting the same tasks is what caused that
    # night's whole run of blocked tasks (empty draft responses misclassified as
    # "infra outage"). SIGKILL can't be caught or ignored, so if the pid is still
    # here a moment later, action_pid was never the right target in the first
    # place (already stale/reused by the time dead-process-check.js read it) --
    # proceeding to spawn a replacement anyway recreates the exact incident.
    # Refuses instead of silently pressing on; a human should look at a pid that
    # won't die, not get a silent second daemon.
    kill_confirmed=false
    for _ in 1 2 3 4 5; do
      kill -0 "$action_pid" 2>/dev/null || { kill_confirmed=true; break; }
      sleep 1
    done
    if ! "$kill_confirmed"; then
      printf '[watchdog] REFUSING to restart %s -- kill -9 on pid %s did not take effect after 5s (still alive). Spawning a replacement now would create a duplicate daemon (confirmed live 2026-08-27: exactly this ran undetected for over an hour). Skipping this restart; investigate pid %s manually.\n' "$action_instance" "$action_pid" "$action_pid" >&2
      return 0
    fi
  fi

  if [[ ${#action_env_pairs[@]} -gt 0 ]]; then
    nohup env "${action_env_pairs[@]}" bash "${SCRIPT_DIR}/${action_script}" "${action_args[@]}" > "${LOG_DIR}/${action_instance}.log" 2>&1 &
  else
    nohup bash "${SCRIPT_DIR}/${action_script}" "${action_args[@]}" > "${LOG_DIR}/${action_instance}.log" 2>&1 &
  fi
  new_pid=$!
  echo "$new_pid" > "${PID_DIR}/${action_pidfile_name}"
  printf '[watchdog] restarted %s (was pid %s, %s) -- new pid %s via %s\n' "$action_instance" "${action_pid:-none}" "$action_reason" "$new_pid" "$action_script" >&2
  return 0
}

dead_process_pass() {
  # The stall listener starts here, as the first statement of every pass: a restart must start it at once, a slow sweep pass must not delay it,
  # a dead listener is restarted on the next tick, and the lock keeps it to one copy. poll-ok: no event signals a listener death to this process,
  # so the existing dead-process tick is the only restart trigger. Idle cost per tick is one lock read and one liveness check.
  # The stalled-task question listener (src/stalled-task-question.js) starts the same way, right after it: it opens a question for the dev manager when a critical task stalls.
  start_singleton_bg "${PID_DIR}/stall-announcer.lock" "${HOME_LOGS}/stall-announcer.log" node "${PACKAGE_SRC_DIR}/stall-announcer.js"
  start_singleton_bg "${PID_DIR}/stalled-task-question.lock" "${HOME_LOGS}/stalled-task-question.log" node "${PACKAGE_SRC_DIR}/stalled-task-question.js"

  # Dead-process detection + restart: a daemon instance whose heartbeat has gone stale
  # (pid confirmed gone, or -- workers only -- pid alive but stuck well past a normal
  # call) gets killed if still lingering and relaunched, same pidfile convention
  # launch.sh itself uses so stop.sh stays accurate afterward. Port of
  # queue-watchdog.ps1's Invoke-DeadProcessCheck; decision logic (staleness/zombie/
  # cooldown) lives in dead-process-check.js, OS-level kill/spawn stays here in bash
  # where the rest of this pipeline's process control already lives. Without this,
  # nothing on Linux ever recovers from worker-1/reviewer crashing -- confirmed
  # 2026-08-14: repeated manual restarts were the ONLY thing keeping this pipeline
  # running for most of that day's development.
  local check_out check_status records_file parse_status rc
  check_out="$(node "${PACKAGE_SRC_DIR}/dead-process-check.js" 2>>"${HOME_LOGS}/dead-process-check.log")"
  check_status=$?
  if (( check_status != 0 )); then
    printf '[watchdog] dead-process-check.js exited %s -- no action this pass (fail closed).\n' "$check_status" >&2
    return 1
  fi

  records_file="$(mktemp)" || { printf '[watchdog] mktemp failed -- aborting this dead-process pass.\n' >&2; return 1; }

  # One node start turns the checker's JSON lines into NUL-terminated fields (format in the header above).
  printf '%s\n' "$check_out" | node -e '
const fs = require("fs");
const clean = (v) => String(v == null ? "" : v).replace(/\0/g, "");
const out = [];
const put = (...fields) => { for (const f of fields) out.push(clean(f)); };
for (const line of fs.readFileSync(0, "utf8").split("\n")) {
  if (line.trim() === "") continue;
  let o = null;
  try { o = JSON.parse(line); } catch (e) { o = null; }
  if (o === null || typeof o !== "object") { put("invalid", clean(line).slice(0, 200)); continue; }
  const args = Array.isArray(o.args) ? o.args : [];
  const env = o.env && typeof o.env === "object" ? Object.entries(o.env) : [];
  put("ok", o.action, o.instanceId, o.pid, o.heartbeat, o.reason, o.script, o.pidfileName, args.length);
  for (const a of args) put(a);
  put(env.length);
  for (const [k, v] of env) put(`${k}=${v}`);
}
process.stdout.write(out.map((f) => f + "\0").join(""));
' > "$records_file" 2>>"${HOME_LOGS}/dead-process-check.log"
  parse_status=$?
  if (( parse_status != 0 )); then
    rm -f "$records_file"
    printf '[watchdog] dead-process record parser exited %s -- no action this pass (fail closed).\n' "$parse_status" >&2
    return 1
  fi

  while :; do
    read_dead_process_record; rc=$?
    if (( rc == 1 )); then break; fi
    if (( rc == 2 )); then
      printf '[watchdog] dead-process record truncated or malformed -- stopping this pass (fail closed).\n' >&2
      break
    fi
    process_dead_process_record
  done 3< "$records_file"
  rm -f "$records_file"
}

start_dead_process_loop() {
  local parent="$1"
  (
    while kill -0 "$parent" 2>/dev/null; do
      dead_process_pass
      sleep "${ORC_TICK_SECS:-60}"
    done
  ) &
  DEAD_PROCESS_LOOP_PID=$!
}
