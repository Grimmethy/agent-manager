#!/usr/bin/env bash
# dead-process-loop.sh -- dead-process detection and restart on its own tick, not behind the sweeps.
#
# Why (2026-12-14, measured live): queue-watcher.sh ran this once per pass of its main loop, after which every sweep ran one after another. One pass took over an hour on a busy
# disk, so a dead lane stayed dead for all of it. The detection logic is unchanged (src/dead-process-check.js decides, this file kills and relaunches).
#
# Usage: start_dead_process_loop PARENT_PID
#   - needs SCRIPT_DIR, PACKAGE_SRC_DIR, PID_DIR, LOG_DIR and HOME_LOGS set by the caller (queue-watcher.sh sets them);
#   - runs dead_process_pass now and then every ORC_TICK_SECS (60), whatever the caller is doing; sets DEAD_PROCESS_LOOP_PID;
#   - one pass at a time: the next tick starts only after the last pass ended;
#   - the loop ends by itself when PARENT_PID is gone, so a killed watchdog leaves nothing running for longer than a tick.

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
  while IFS= read -r action_line; do
    [[ -n "$action_line" ]] || continue
    action_kind="$(echo "$action_line" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.action||"")}catch(e){}')"
    action_instance="$(echo "$action_line" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.instanceId||"")}catch(e){}')"
    action_pid="$(echo "$action_line" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.pid||"")}catch(e){}')"
    action_reason="$(echo "$action_line" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.reason||"")}catch(e){}')"

    if [[ "$action_kind" == "flag" ]]; then
      printf '[watchdog] %s looks dead (%s) but no restart rule matches -- flagging only.\n' "$action_instance" "$action_reason" >&2
      continue
    fi

    # kill-orphan (2026-08-24, pipeline hardening): dead-process-check.js's own
    # findOrphanedModelCallProcesses() -- a `node local-draft.js` reparented to pid 1
    # (its real daemon parent confirmed gone) still holding real resources (the GPU
    # single-flight lock, most critically) with nothing left waiting on its result.
    # No script/pidfileName fields on this action kind at all -- just kill and move on,
    # never fall through to the restart logic below which expects those fields.
    if [[ "$action_kind" == "kill-orphan" && -n "$action_pid" ]]; then
      kill -9 "$action_pid" 2>/dev/null
      printf '[watchdog] killed orphaned model-call process pid %s (%s)\n' "$action_pid" "$action_reason" >&2
      continue
    fi

    # Only these kinds spawn a daemon; they share one kill-check, pidfile and start path.
    case "$action_kind" in
      restart|restart-after-kill|start-missing) ;;
      *) continue ;;
    esac

    action_script="$(echo "$action_line" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.script||"")}catch(e){}')"
    action_pidfile_name="$(echo "$action_line" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.pidfileName||"")}catch(e){}')"
    mapfile -t action_args < <(echo "$action_line" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));(o.args||[]).forEach(a=>console.log(a))}catch(e){}')
    # env (2026-09-07, Grimmethy: "the p40 has 2 tasks running on it and the gtx is
    # idle" -- root-caused live to THIS restart path: worker-p40/worker-reasoning-p40
    # need the OLLAMA_URL/LOCAL_MODEL env launch.sh's own start_bg() wraps them in
    # (routes to the P40 passthrough VM's own Ollama instead of the host's), but this
    # restart path used to spawn a bare `bash local-worker.sh <id>` with none of that --
    # confirmed live: a watchdog-restarted worker-p40 silently fell back to the HOST's
    # model, fighting worker-1/reviewer for the host GPU's lock instead of ever
    # touching the P40 again. dead-process-check.js's restartTargetFor() now includes
    # this lane's own env when applicable (empty/absent for every other instance,
    # exactly as before); KEY=VALUE pairs here, not JSON, so this becomes a plain `env`
    # prefix below -- same shape action_args already uses for the same reason.
    mapfile -t action_env_pairs < <(echo "$action_line" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));Object.entries(o.env||{}).forEach(([k,v])=>console.log(`${k}=${v}`))}catch(e){}')

    if [[ "$action_kind" == "restart-after-kill" && -n "$action_pid" ]]; then
      # Last-moment recheck: dead-process-check.js decided this instance was dead,
      # but a manual restart (launch.sh / stop.sh / agent-manager) may have raced in
      # between that decision and this spawn. If the pidfile now holds a live pid,
      # someone already restarted it -- skip to avoid a duplicate.
      if [[ -n "$action_pidfile_name" && -f "$PID_DIR/$action_pidfile_name" ]]; then
        _recheck_pid="$(cat "$PID_DIR/$action_pidfile_name" 2>/dev/null)"
        if [[ -n "$_recheck_pid" ]] && kill -0 "$_recheck_pid" 2>/dev/null; then
          printf '[watchdog] %s pidfile held by live pid %s -- skipping restart (manual restart raced in)\n' \
            "$action_instance" "$_recheck_pid" >&2
          continue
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
        continue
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
  done < <(node "${PACKAGE_SRC_DIR}/dead-process-check.js" 2>>"${HOME_LOGS}/dead-process-check.log")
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
