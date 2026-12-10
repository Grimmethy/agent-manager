#!/usr/bin/env bash
# Queue-watchdog / pipeline-doctor daemon. Periodically checks draft items
# are progressing (not stuck in pending state after being picked up).
set -u

# Locate this scripts/ dir regardless of invocation origin — same reliability
# pattern all four daemons use so relative paths don't break us when bash is
# backgrounded with no specific cwd.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Load shared env + require AGENT_MANAGER_REPO_ROOT, MODEL_URL (same check
# applied to every daemon; logs [common] ERROR and exits if missing).
source "${SCRIPT_DIR}/orc-common.sh"
source "${SCRIPT_DIR}/lib/start-singleton-bg.sh"

readonly INSTANCE_ID="${1:-watchdog}"    # same naming as PowerShell's $env:InstanceID per-daemon.

# Snapshot file path: parsed from --snapshot-file CLI flag or QUEUE_SNAPSHOT_FILE env var.
# Default pattern: /dev/shm/agent-manager-queue-tick-<instanceId>.json where <instanceId>
# comes from AGENT_MANAGER_INSTANCE_ID. Each script independently parses the flag/env and
# forwards the path to its Node.js entry point.
SNAPSHOT_FILE="${QUEUE_SNAPSHOT_FILE:-}"

# Refuse to start if a live process already holds this instanceId -- see local-worker.sh's
# identical call and agent-manager-common.sh's check_instance_liveness for the full rationale.
# Applies to the watchdog's OWN identity here -- distinct from (and unrelated to) the
# dead-PROCESS restart logic this same daemon runs later in its loop for the OTHER daemons.
check_instance_liveness "$INSTANCE_ID" || exit 1

# Graceful stop: same reasoning as the other daemons' traps -- deferred until the current
# foreground tick (dead-process check / reject-retry check / stale scan) returns, so this
# never gets killed mid-restart-decision and leaves a half-restarted worker behind.
trap 'printf "[watchdog] SIGTERM/SIGINT received -- exiting after current tick.\n" >&2; exit 0' TERM INT

# Matches launch.sh's own STATE_DIR/PID_DIR exactly -- restarts here must write to the SAME
# pidfiles launch.sh uses, or stop.sh's/is_running()'s bookkeeping goes stale the moment
# this daemon restarts something.
PID_DIR="${HOME}/.local/state/agent-manager/pids"
mkdir -p "$PID_DIR" 2>/dev/null
# Shared with python/dashboard/app.py (proactive_sweep_lock_path): whoever starts the proactive decompose sweep takes this lock first.
PROACTIVE_LOCK="${PID_DIR}/proactive-file-decompose.lock"
BRAIN_DUMP_RECONCILE_LOCK="${PID_DIR}/brain-dump-reconcile.lock"
STALENESS_TRIAGE_LOCK="${PID_DIR}/staleness-triage.lock"
FIX_SIGNATURE_LOCK="${PID_DIR}/fix-signature-sweep.lock"

# HOME_LOGS: temp dir for watchdog status logs (same shape PS pipeline-doctor.ps1 uses).
HOME_LOGS="$(mktemp -d)"

echo '[queue-watcher] loaded env, HOME_LOGS='"$HOME_LOGS" >&2
echo "[queue-watcher] instance=$INSTANCE_ID waiting ${ORC_TICK_SECS:-60}s for first tick." >&2

STARTED_AT="$(date -u '+%FT%T.%NZ' 2>/dev/null)"

# Resolve a NAMED, enabled AGENT_MANAGER_REGISTER_PATH plugin's root directory (S5a of the
# hub-tasks extraction, 2026-09-25) -- see src/resolve-plugin-root.js for the real logic
# and its test coverage. Echoes the plugin's root dir (one level above its register.js), or
# nothing if not found/not enabled -- never errors, so a caller can safely test
# `[[ -n "$root" ]]` the same way the pre-existing hygiene check below did.
resolve_plugin_root() {
  node "${PACKAGE_SRC_DIR}/resolve-plugin-root.js" "$1" 2>/dev/null
}

# Infinite polling loop — bash while : form identical to PowerShell's while ($true).
while :; do
    printf '[watchdog] %s tick: checking pending items for staleness\n' "${INSTANCE_ID}" >&2
    write_heartbeat_file "$INSTANCE_ID" "idle" "" "" "" "$STARTED_AT"   # previously never called anywhere in this script -- same "invisible to the dashboard even while alive" gap as the other two daemons.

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
      printf '[watchdog] restarted %s (was pid %s, %s) -- new pid %s via %s\n' "$action_instance" "$action_pid" "$action_reason" "$new_pid" "$action_script" >&2
    done < <(node "${PACKAGE_SRC_DIR}/dead-process-check.js" 2>>"${HOME_LOGS}/dead-process-check.log")

    # Lane health probe (src/lane-health.js): one tiny generation per idle lane every ~10 min, so a lane that is up but crawling (2026-10-17: RX 580 memory
    # clock stuck at 300 MHz, 0.6 tok/s) is flagged as degraded instead of looking like a task that is too big. Self-throttled and run in the background (a probe of a crawling lane can take its full timeout); kill switch AGENT_MANAGER_LANE_HEALTH=off.
    ( node "${PACKAGE_SRC_DIR}/lane-health.js" >/dev/null 2>>"${HOME_LOGS}/lane-health.log" || true ) &

    # Reject-retry-requeue: a task genuinely rejected by review (blockedStage:'review') gets
    # one more redraft attempt, up to reject-retry-check.js's own retry cap -- port of
    # queue-watchdog.ps1's Invoke-RejectRetryCheck (that script's OTHER job, dead-process
    # detection/restart, is not ported here; a separate, still-open gap). Runs every tick,
    # unconditionally, before the pending-staleness check below -- without this, EVERY
    # review-stage rejection was a permanent dead end on Linux (confirmed live 2026-08-14:
    # 17 real blocked tasks, zero retries, since nothing here ever looked at
    # ornithRejectCount at all).
    reject_retry_result="$(node "${PACKAGE_SRC_DIR}/reject-retry-check.js" 2>>"${HOME_LOGS}/reject-retry-check.log")"
    printf '[watchdog] reject-retry-check: %s\n' "$reject_retry_result" >&2

    # Apply-retry-requeue: the same idea as reject-retry-check.js above, for the apply
    # stage instead of review (blockedStage:'apply', not 'review' -- recordApplyOutcome
    # in apply-task.js deliberately stamps its own blockedStage so the two checks never
    # collide over the same task). 2026-08-24, pipeline hardening: caught live -- an
    # apply-failed task (a stale diff, conflicting with an unrelated sibling task's own
    # change landed on the same file in between draft and apply) sat in queue/blocked/
    # requiring a human to manually diagnose and requeue by hand, exactly the same
    # permanent-dead-end shape review rejections had before reject-retry-check.js
    # existed. apply-adhoc-diff.js's own --3way retry already resolves most of this
    # class automatically; this is the safety net for when even that can't reconcile.
    apply_retry_result="$(node "${PACKAGE_SRC_DIR}/apply-retry-check.js" 2>>"${HOME_LOGS}/apply-retry-check.log")"
    printf '[watchdog] apply-retry-check: %s\n' "$apply_retry_result" >&2

    # Plugin drains (the drain registry helper in src/): while stop.sh's pipeline-stopped marker exists, SIGTERM any drain still running; otherwise drop the pidfile of a dead one. Its own
    # [watchdog] lines go to this log; it never fails the tick.
    node "${PACKAGE_SRC_DIR}/drain-registry.js" sweep >/dev/null || true

    # Forge mode (src/forge-mode.js): ends by itself after 6 hours or when the GPU session is gone; a no-op when not in forge mode. Never fails the tick.
    bash "${SCRIPT_DIR}/forge-mode.sh" expire >/dev/null || true

    # --- required plugins (begin) ---
    # Every tick, each unmet entry of config/required-plugins.json (src/required-plugins.js) is a loud, readable error in this log, never a silent skip: the failure text
    # (stderr of the check) is kept and the status lines are dropped. The hub-tasks check below stays: it also decides whether the hub sweeps run this tick.
    _required_plugins_err="$(node "${PACKAGE_SRC_DIR}/required-plugins.js" 2>&1 >/dev/null)" || printf '[watchdog] %s\n' "$_required_plugins_err" >&2
    # --- required plugins (end) ---

    # Coordinator sweep + rejected-hub-disposition-backfill moved to
    # agent-manager-hub-tasks (S5e of the hub-tasks extraction, 2026-09-25) -- resolved by
    # NAME via resolve_plugin_root (S5a), same mechanism the hygiene sweeps below already
    # use. Unlike those optional sweeps, this is NOT skippable: every in-flight hub depends
    # on coordinator-sweep running every tick to reconcile, so a missing plugin is a loud
    # stderr error, not a silent no-op forever.
    _hub_tasks_root="$(resolve_plugin_root "agent-manager-hub-tasks")"
    if [[ -z "$_hub_tasks_root" ]]; then
      printf '[watchdog] ERROR: agent-manager-hub-tasks plugin not found/enabled -- coordinator-sweep and rejected-hub-disposition-backfill are NOT running this tick. Every in-flight hub goes unreconciled until this plugin loads. Check plugins.json.\n' >&2
    else
      # Coordinator sweep: a RESOLUTION: decompose parent lives in queue/coordinating/ with
      # a sub-task checklist; this reconciles each child's real state onto the parent and
      # moves the parent to done/ once every child is finished. Cheap (one small readdir),
      # so it runs every tick like the retry checks above.
      coordinator_result="$(node "${_hub_tasks_root}/src/coordinator-sweep.js" 2>>"${HOME_LOGS}/coordinator-sweep.log")"
      printf '[watchdog] coordinator-sweep: %s\n' "$coordinator_result" >&2

      # One-time historical backfill (2026-09-14, screaminggoatclubmt: "should we be
      # archiving this pile of adhoc tasks?" -> "Fold it into the watchdog sweep."):
      # coordinator-sweep above only fixes a hub still sitting in coordinating/ at the
      # moment it runs -- this relabels + archives the 28 real hubs that were already
      # (mis)closed into done/'s top level as 'merged' before that fix landed. Idempotent
      # and cheap (one readdir) once the historical pile is cleared, so safe to leave
      # running every tick indefinitely rather than pull back out.
      rejected_hub_backfill_result="$(node "${_hub_tasks_root}/src/rejected-hub-disposition-backfill.js" 2>>"${HOME_LOGS}/rejected-hub-disposition-backfill.log")"
      printf '[watchdog] rejected-hub-disposition-backfill: %s\n' "$rejected_hub_backfill_result" >&2
    fi

    # Known-fixed-failure sweep (2026-09-20, PF function-length-fix-ac-3 sat in needs-clarification ~40 min after its failures were
    # fixed by hand-merged PRs): src/known-fixed-failures.js lists failure classes whose fix has landed; this requeues, once, each
    # blocked / needs-clarification task that failed on one BEFORE the fix went live. Cheap (two small readdirs). Kill switch
    # AGENT_MANAGER_FIX_SIGNATURE_SWEEP=false.
    # Run DETACHED and single-instance (2026-12-02, measured: 18.5 s per run inside the tick, where all 14 triggers wait): start_singleton_bg, its summary goes to its log.
    start_singleton_bg "$FIX_SIGNATURE_LOCK" "${HOME_LOGS}/fix-signature-sweep.log" node "${PACKAGE_SRC_DIR}/fix-signature-sweep.js"

    # Derived-finding premise sweep (2026-09-21, PF: 33 of 35 abandoned tasks died within 12 h, median 1.3 h -- findings about a fast-moving project go
    # stale before they are worked). Deterministic, no model: retires a derived_task whose raising task was abandoned, or whose cited files are ALL
    # gone from the working tree / origin/main, before a lane drafts it; also reports the ones held behind an overlapping open task. See
    # derived-gate.js. Kill switches AGENT_MANAGER_DERIVED_PREMISE_SWEEP=false, AGENT_MANAGER_DERIVED_HOLD=false.
    derived_premise_result="$(node "${PACKAGE_SRC_DIR}/derived-premise-sweep.js" 2>>"${HOME_LOGS}/derived-premise-sweep.log")"
    printf '[watchdog] derived-premise-sweep: %s\n' "$derived_premise_result" >&2

    # Fabricated-path recheck (2026-09-21, PF arch-discovery-community-5): the candidate grounding gate judged paths against a working tree that had been
    # left on a stale branch and blocked a valid task NON-retryably. Requeues a task blocked for "fabricated file path(s)" when every one of those paths
    # exists on origin/<main> (once per task). Deterministic. Kill switch AGENT_MANAGER_FABRICATED_PATH_RECHECK=false. See fabricated-path-recheck-sweep.js.
    fabricated_path_result="$(node "${PACKAGE_SRC_DIR}/fabricated-path-recheck-sweep.js" 2>>"${HOME_LOGS}/fabricated-path-recheck-sweep.log")"
    printf '[watchdog] fabricated-path-recheck-sweep: %s\n' "$fabricated_path_result" >&2

    # Grounding recheck (2026-09-28): every registered postImplementCheck grounding gate (deep_dive, pipeline_debrief,
    # function_length_review) stamps reviewInconclusive:true on a block, meant as "a re-roll-worthy gate flake, not a
    # genuine reviewer REJECT" -- but reject-retry-check.js's own entry gate excludes every reviewInconclusive task, and
    # fabricated-path-recheck-sweep.js above only covers ONE specific gate. This sweep is source-agnostic: re-runs
    # whatever postImplementCheck IS registered for a task's own source against its EXISTING implementResponse, releases
    # straight to approved/ if it now passes, grants one real redraft chance if it does not, and escalates (or, for
    # pipeline_debrief/pipeline_forensics, marks exhausted in place) on a second failure. Kill switch
    # AGENT_MANAGER_GROUNDING_RECHECK=false. See grounding-recheck-sweep.js.
    grounding_recheck_result="$(node "${PACKAGE_SRC_DIR}/grounding-recheck-sweep.js" 2>>"${HOME_LOGS}/grounding-recheck-sweep.log")"
    printf '[watchdog] grounding-recheck-sweep: %s\n' "$grounding_recheck_result" >&2

    # Branch-conflict re-admission (2026-10-09, TaxHarvest): a single-task agent/* branch that conflicts with main (seen on two runs >= 10 min apart) gets
    # one redraft against current main, with a main-moved priorVerdict naming the conflicting files and telling the drafter to check first whether the change
    # already landed. Never touches hub children, stacked tasks, shared branches, human-prioritised tasks, or rivals that conflict only with each other.
    # AGENT_MANAGER_CONFLICT_READMIT=off|dry-run|on (default dry-run). See branch-conflict-readmit-sweep.js.
    # Gated (2026-11-03, ADR-0024): runs only when the project's done/, verdict file or remote refs changed, a sweep is waiting for its second sighting, or the 30 minute safety net is due.
    if sweep_gate_skips project "$PIPELINE_DIR"; then conflict_readmit_result="skipped: nothing changed"
    else conflict_readmit_result="$(node "${PACKAGE_SRC_DIR}/branch-conflict-readmit-sweep.js" 2>>"${HOME_LOGS}/branch-conflict-readmit-sweep.log")"; fi
    printf '[watchdog] branch-conflict-readmit-sweep: %s\n' "$conflict_readmit_result" >&2

    # Live-checkout sync (FF-3/3a, FF-3/3b, FF-3/3c): event path plus one slow reconcile as a safety net.
    # Event path: onBranchMerged drains the queue-events journal for branch_merged events and runs syncLiveCheckout only when one exists (no git on idle ticks).
    # Pending-drain guard: drainStep runs only when live-sync-pending.json exists (a fast-forward touched pipeline code and the pipeline needs restarting).
    # Slow reconcile (1a): runs syncLiveCheckout once per AGENT_MANAGER_LIVE_SYNC_RECONCILE_MINUTES (default 30) as a safety net for missed events;
    #   the journal is the source of truth, this catches direct pushes that forgot to emit. Idle cost: one stat + one small JSON read, no git.
    #   Last-run state lives in <pipelineDir>/instances/live-sync-last-reconcile.json with { at, checked, found } written atomically.
    #   found = drift that needed repair (action 'ff' or 'would-ff' means one branch was behind and addressed).
    #   No event exists for this pass because a direct push to origin/ does not announce; measured idle cost is one stat + one read.
    _live_sync_last_reconcile_file="$PIPELINE_DIR/instances/live-sync-last-reconcile.json"
    _live_sync_reconcile_min="${AGENT_MANAGER_LIVE_SYNC_RECONCILE_MINUTES:-30}"
    # Keep _live_sync_reconcile_min at least 1 (anything non-positive keeps 30 via the default above; this is a safety net).
    if ! [[ "$_live_sync_reconcile_min" =~ ^[0-9]+$ ]] || [[ "$_live_sync_reconcile_min" -lt 1 ]]; then
      _live_sync_reconcile_min=30
    fi
    _live_sync_reconcile_due=false
    if [[ ! -f "$_live_sync_last_reconcile_file" ]]; then
      _live_sync_reconcile_due=true
    else
      _last_at="$(node -e 'try{const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(d&&d.at||"")}' "$_live_sync_last_reconcile_file" 2>/dev/null)"
      if [[ -n "$_last_at" && "$_last_at" != "" ]]; then
        _now_ms="$(date +%s%N 2>/dev/null || echo 0)"
        _last_ms="$(node -e "console.log(Date.parse('${_last_at}'))" 2>/dev/null || echo 0)"
        if [[ "$_now_ms" != "0" && "$_last_ms" != "0" && "$_last_ms" != "NaN" ]]; then
          _diff_sec=$(( (_now_ms - _last_ms) / 1000 ))
          _threshold_sec=$(( _live_sync_reconcile_min * 60 ))
          if [[ "$_diff_sec" -ge "$_threshold_sec" ]]; then
            _live_sync_reconcile_due=true
          fi
        else
          _live_sync_reconcile_due=true
        fi
      else
        _live_sync_reconcile_due=true
      fi
    fi
    # poll-ok: slow reconcile runs here on the watchdog clock when the interval has elapsed
    if "$_live_sync_reconcile_due"; then
      _reconcile_result="$(node "${PACKAGE_SRC_DIR}/live-checkout-sync.js" "$PIPELINE_DIR" --pipeline-dir "$PIPELINE_DIR" 2>>"${HOME_LOGS}/live-checkout-reconcile.log")"
      _reconcile_action="$(echo "$_reconcile_result" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o&&o.action||"")}' 2>/dev/null || echo "")"
      _reconcile_checked=false
      _reconcile_found=0
      case "$_reconcile_action" in
        ff|would-ff) _reconcile_checked=true; _reconcile_found=1 ;;
        current|skipped|error|refused) _reconcile_checked=true ;;
        *) _reconcile_checked=false; _reconcile_found=0 ;;
      esac
      _now_iso="$(date -u '+%FT%T.%NZ' 2>/dev/null || date -u '+%FT%TZ')"
      mkdir -p "$PIPELINE_DIR/instances" 2>/dev/null
      node -e "
        const fs = require('fs');
        const path = '${_live_sync_last_reconcile_file}';
        const data = { at: '${_now_iso}', checked: ${_reconcile_checked}, found: ${_reconcile_found} };
        fs.writeFileSync(path + '.tmp', JSON.stringify(data, null, 2) + '\\n');
        fs.renameSync(path + '.tmp', path);
      " 2>/dev/null || true
      printf '[watchdog] live-checkout-reconcile: %s (checked=%s found=%s)\n' "$_reconcile_result" "$_reconcile_checked" "$_reconcile_found" >&2
    else
      printf '[watchdog] live-checkout-reconcile: skipped (interval not elapsed, last run %s)\n' "${_last_at:-never}" >&2
    fi

    # Pending-drain guard (FF-3/3c): drainStep checks the live-sync-pending.json record and takes one step toward restarting the pipeline if the record exists.
    # With no record it returns 'none' at once (idle cost: one stat call). Gated on the file's existence so an idle tick costs nothing.
    if [[ -f "$PIPELINE_DIR/instances/live-sync-pending.json" ]]; then
      drain_step_result="$(node "${PACKAGE_SRC_DIR}/live-checkout-drain.js" --pipeline-dir "$PIPELINE_DIR" 2>>"${HOME_LOGS}/live-checkout-drain.log")"
      printf '[watchdog] live-checkout-drain-step: %s\n' "$drain_step_result" >&2
    fi

    # onBranchMerged (FF-3/3a event path): drains the queue-events journal for branch_merged events and runs syncLiveCheckout only when one exists.
    # Gated internally by onBranchMerged (returns { action: 'idle' } if no branch_merged event), so no git on idle ticks.
    on_branch_merged_result="$(node "${PACKAGE_SRC_DIR}/live-checkout-sync.js" --pipeline-dir "$PIPELINE_DIR" 2>>"${HOME_LOGS}/live-checkout-sync.log")"
    printf '[watchdog] on-branch-merged: %s\n' "$on_branch_merged_result" >&2

    # Branch-defect re-admission (2026-10-24): the paired sweep for a defect verdict. A single-task agent/* branch whose task carries a CURRENT chat/manual
    # needs-work verdict (priorVerdict.sha == the branch head, seen on two runs >= 10 min apart) gets ONE redraft with the reviewer's reasons; a second
    # needs-work after that is left for a human. Same exclusions as the conflict sweep (hub children, stacked, shared branches, human-prioritised tasks).
    # AGENT_MANAGER_DEFECT_READMIT=off|dry-run|on (default dry-run). See branch-defect-readmit-sweep.js (chat, manual and worker needs-work verdicts count).
    if sweep_gate_skips project "$PIPELINE_DIR"; then defect_readmit_result="skipped: nothing changed"
    else defect_readmit_result="$(node "${PACKAGE_SRC_DIR}/branch-defect-readmit-sweep.js" 2>>"${HOME_LOGS}/branch-defect-readmit-sweep.log")"; fi
    printf '[watchdog] branch-defect-readmit-sweep: %s\n' "$defect_readmit_result" >&2

    # Redo supersession (2026-10-30): when a redo task (promptContext.redoOf) has merged, record a discard verdict on the Unmerged Branches card of the task it replaced,
    # so the old needs-work branch does not sit in the pool until a human notices. Records only; the owner's Discard click deletes the branch.
    # AGENT_MANAGER_REDO_SUPERSEDE=off|dry-run|on (default on). See redo-supersede-sweep.js.
    # Global (it reads every registered project's done/), so it runs ONCE per tick here, behind its own gate, and not again for each pool project below.
    if sweep_gate_skips global-redo; then redo_supersede_result="skipped: nothing changed"
    else redo_supersede_result="$(node "${PACKAGE_SRC_DIR}/redo-supersede-sweep.js" 2>>"${HOME_LOGS}/redo-supersede-sweep.log")"; fi
    printf '[watchdog] redo-supersede-sweep: %s\n' "$redo_supersede_result" >&2

    # Pinned cloud lanes (2026-12-01): a lane pinned to one task (POST /api/pin-task) is on only until that task has left it. This settles every pin whose task
    # has left: the lane's switch goes off, then its gateway stops. With no pin record it is one directory listing; it never waits on a model.
    pinned_lane_settle_result="$(node "${PACKAGE_SRC_DIR}/pinned-lane-cli.js" settle 2>>"${HOME_LOGS}/pinned-lane-settle.log")"
    printf '[watchdog] pinned-lane-settle: %s\n' "$pinned_lane_settle_result" >&2

    # Brain-dump reconcile (HUB0226): closes a brain-dump entry when a task that names it has merged or been superseded. Why a poll and not an event: tasks reach
    # done/ from the dashboard merge route (python), apply-task (node) and sweeps, so there is no single writer to announce; the one signal all of them leave is the
    # mtime of queue/done (plus the brain dump file's own mtime). Idle cost: two stat calls and this node start; reconcile only runs when one moved, and a 6 hour
    # full run counts what the mtimes missed. AGENT_MANAGER_BRAIN_DUMP_RECONCILE=off|dry-run|on (default dry-run). See brain-dump-reconcile-sweep.js.
    # Run DETACHED and single-instance (2026-12-02, measured: a run took 20 to 28 minutes at 100% CPU, three times in one day, and ran INLINE in this tick, so all 14
    # triggers (merger, manager, drains) and the restart of dead lanes waited behind it). start_singleton_bg takes a kernel lock (a second tick never starts a second copy)
    # and the sweep's one JSON summary line goes to its log, like the proactive sweep below.
    start_singleton_bg "$BRAIN_DUMP_RECONCILE_LOCK" "${HOME_LOGS}/brain-dump-reconcile-sweep.log" node "${PACKAGE_SRC_DIR}/brain-dump-reconcile-sweep.js"

    # Expiry sweep (2026-09-24, change_review flood): retires a QUEUED task whose subject went stale while it waited, for any source that
    # declares an `expiry` hook on its registration (change_review: a review of a commit older than its recency window). Source-agnostic --
    # core names no plugin source. archive -> done/_archived_no_action/ stamped terminalDisposition 'aged-out'; a task already holding an
    # approved result goes to approved/ instead. Throttled internally (once per 30 min), so this line is cheap on most ticks.
    # Kill switch AGENT_MANAGER_EXPIRY_SWEEP=false. See expiry-sweep.js.
    expiry_result="$(node "${PACKAGE_SRC_DIR}/expiry-sweep.js" 2>>"${HOME_LOGS}/expiry-sweep.log")"
    printf '[watchdog] expiry-sweep: %s\n' "$expiry_result" >&2

    # Blocked-cluster sweep (2026-09-12, screaminggoatclubmt: "we have 4 separate instances
    # with a bespoke solution each... a way to combine these patterns"): the concrete,
    # buildable half of that question -- normalizes queue/blocked/'s blockedReason text
    # (same fingerprinting this session did by hand, repeatedly) and files a side-finding
    # when a cluster is new or has grown meaningfully since it was last reported, so a
    # systemic gap surfaces proactively instead of waiting for a human to notice a pile-up
    # (this session's own real clusters reached 21 and 31 tasks before anyone happened to
    # go looking). Cheap (one small readdir over queue/blocked/, same cost class as
    # coordinator-sweep above), runs every tick.
    blocked_cluster_result="$(node "${PACKAGE_SRC_DIR}/blocked-cluster-sweep.js" 2>>"${HOME_LOGS}/blocked-cluster-sweep.log")"
    printf '[watchdog] blocked-cluster-sweep: %s\n' "$blocked_cluster_result" >&2

    # Pipeline-health-audit sweep (2026-09-15, root-caused live: a 22+ hour Ollama hang --
    # every worker draft call timing out, throughput fully stopped, 80+ tasks piled up in
    # pending/). pipeline-health-audit.js's own LOG_ERROR_SIGNATURES already recognizes
    # this exact shape ('ollama-request-timeout') and would have filed an actionable
    # finding -- but nextPipelineHealthAuditTask() was ONLY ever reachable as a registered
    # task source (priority 90, "an operational incident can be actively costing
    # throughput"), so it never got a turn in getNextTask()'s priority ladder while a real
    # backlog -- exactly what an unnoticed incident causes -- kept outranking it.
    # instances/.health-audit-schedule.json's lastCheckedAt hadn't moved in 38+ hours.
    # No priority number fixes "must run even when everything is busy" -- it has to run
    # independent of the ladder, like every sweep on this list already does. Harmless
    # alongside the still-registered task-source path: both share the same hourly
    # isDue()/markChecked() gate, so whichever runs first in the window satisfies it.
    pipeline_health_audit_result="$(node "${PACKAGE_SRC_DIR}/pipeline-health-audit-sweep.js" 2>>"${HOME_LOGS}/pipeline-health-audit-sweep.log")"
    printf '[watchdog] pipeline-health-audit-sweep: %s\n' "$pipeline_health_audit_result" >&2

    # Task-log reconcile: `applied` used to be the last event in a done task's history, so
    # an update audit could not tell from the log whether a task's code actually reached
    # origin/<main>, is still on an unmerged agent/<id> branch, or was applied to a branch
    # that has since vanished (lost work). This resolves the true state from git and appends
    # a terminal disposition event (merged / pending-merge / abandoned / filed / noop /
    # applied-direct). Incremental via queue/task-log-reconcile-state.json -- one
    # fetch+git-harvest per run (2026-09-08: fetch is now unconditional here, not gated
    # behind --backfill/--fetch -- root-caused a false "abandoned: work lost" verdict on
    # two genuinely still-open branches caused by this routine tick trusting a stale
    # local ref cache instead of asking origin), then only new arrivals + the small
    # pending-merge set are re-read, so it is still cheap enough to run every tick like
    # the sweeps above. `npm run task-log-reconcile -- --report` (or -- --backfill) for
    # the human-facing audit view; -- --reclassify to re-check records already closed as
    # noop or abandoned.
    task_log_result="$(node "${PACKAGE_SRC_DIR}/task-log-reconcile.js" 2>>"${HOME_LOGS}/task-log-reconcile.log")"
    printf '[watchdog] task-log-reconcile: %s\n' "$task_log_result" >&2

    # Concept build-tally backfill (2026-09-06, Grimmethy: "I envision them as a sort of
    # hub we can return to and develop and optimize over time"): links a shipped done/
    # task to any tracked concept whose name it mentions verbatim -- the only backfill
    # signal deterministic enough to trust without a model judgment call. Bounded by its
    # own wall-clock budget + a state file (queue/concept-tally-backfill-state.json) that
    # remembers every task id already checked, the same discipline task-log-reconcile.js
    # above needs -- see _concept_task_history_rows in app.py for the real 73s/6,077-file
    # unbounded-scan hazard this budget exists to never repeat, even on its first run.
    concept_backfill_result="$(node "${PACKAGE_SRC_DIR}/concept-tally-backfill.js" 2>>"${HOME_LOGS}/concept-tally-backfill.log")"
    printf '[watchdog] concept-tally-backfill: %s\n' "$concept_backfill_result" >&2

    # Auto-confirm review: queue/awaiting-confirm/ is no longer a pure human gate. A held
    # task (a Group B delete batch, or a pipeline_forensics root-cause report) gets a small
    # local CONFIRM/DENY majority vote -- confident CONFIRM moves it back to approved/ for a
    # real apply re-run, confident DENY archives it, anything inconclusive stays here for a
    # human. Cheap when awaiting-confirm/ is empty (the common case). Disable with
    # AGENT_MANAGER_AUTO_CONFIRM_REVIEW=false.
    auto_confirm_result="$(node "${PACKAGE_SRC_DIR}/auto-confirm-review.js" 2>>"${HOME_LOGS}/auto-confirm-review.log")"
    printf '[watchdog] auto-confirm-review: %s\n' "$auto_confirm_result" >&2

    # Adhoc staleness flag: scans queue/blocked/ + queue/needs-clarification/ for adhoc /
    # brain-dump tasks that are DEAD (work already shipped, a duplicate, an invalid premise,
    # a decompose-loop, or a hard capability ceiling) and stamps a `stalenessFlag` on the
    # task -- it never moves or deletes anything. High-confidence deterministic hits flag
    # directly; medium ones get a local CONFIRM/DENY vote. A human retires or keeps it from
    # the dashboard. Cheap unless something actually trips a criterion. Disable with
    # AGENT_MANAGER_ADHOC_STALENESS_FLAG=false.
    # DETACHED (2026-12-02, measured inside the tick: adhoc-staleness-flag 253 s, needs-clarification-triage 70 s and once a 15 minute hang, while all 14 triggers
    # and the dead-lane respawn waited): the flag and then the triage run as ONE chain under one lock (the triage needs the flag fresh, see below), started through
    # start_singleton_bg; a second tick finds the lock held and starts nothing, and a hung triage can block only this chain, never the tick. Each script's output goes
    # to its own log as before.
    start_singleton_bg "$STALENESS_TRIAGE_LOCK" "${HOME_LOGS}/staleness-triage-chain.log" bash -c 'node "$1/adhoc-staleness-flag.js" >>"$2/adhoc-staleness-flag.log" 2>&1; node "$1/needs-clarification-triage.js" >>"$2/needs-clarification-triage.log" 2>&1' _ "$PACKAGE_SRC_DIR" "$HOME_LOGS"

    # Context-trim sweep: queue/blocked/ candidate-fulfillment tasks (observability_fix,
    # arch_review, performance_fix, ...) ground on a file snapshot taken once at
    # candidate-creation time -- if the real file has since moved, every retry re-anchors
    # against the same stale, noisy window and reproduces the same rejection forever
    # (root-caused live via the 54KB observability-fix-ac-111). This re-reads each declared
    # file and re-windows it against current content, requeuing when that measurably helps
    # (a Snippet fuzzy-match flip, a confidence-tier improvement, or a material content
    # delta) and flagging task.contextTrimFlag otherwise. No model calls, no vote. Disable
    # with AGENT_MANAGER_CONTEXT_TRIM_SWEEP=false.
    context_trim_result="$(node "${PACKAGE_SRC_DIR}/context-trim-sweep.js" 2>>"${HOME_LOGS}/context-trim-sweep.log")"
    printf '[watchdog] context-trim-sweep: %s\n' "$context_trim_result" >&2

    # Side-finding sweep: drains queue/side-findings-inbox/ (a model flagging something
    # it noticed outside its current task -- a SIDE-FINDING: block, see src/side-finding.js)
    # into brain-dump.json, one batched read+write per tick. A near-duplicate of an
    # existing machine-raised finding increments its count instead of filing a second
    # entry; a genuinely new one is filed status:'captured' and flows through the normal
    # brain_dump_sort pipeline like any human-typed note. Cheap when the inbox is empty.
    # Disable with AGENT_MANAGER_SIDE_FINDING_SWEEP=false.
    side_finding_result="$(node "${PACKAGE_SRC_DIR}/side-finding-sweep.js" 2>>"${HOME_LOGS}/side-finding-sweep.log")"
    printf '[watchdog] side-finding-sweep: %s\n' "$side_finding_result" >&2

    # Context-log sweep: drains queue/context-log-inbox/ (Chat's own CONTEXT-LOG: block,
    # emitted at the end of every response -- see src/context-log-marker.js) into one
    # Second Brain note per chat session under Agent Manager Reports/Chat Context Logs/ --
    # a durable, cross-referenced backstop for Chat's own message-window trimming. Never
    # routed through brain_dump_sort/brain-dump.json (would flood the human-facing Brain
    # Dump tab); a TASK-REF: the model names is only ever linked ([[project]]) once
    # verified to still exist, never guessed. Cheap when the inbox is empty. Disable with
    # AGENT_MANAGER_CONTEXT_LOG_SWEEP=false.
    context_log_result="$(node "${PACKAGE_SRC_DIR}/context-log-sweep.js" 2>>"${HOME_LOGS}/context-log-sweep.log")"
    printf '[watchdog] context-log-sweep: %s\n' "$context_log_result" >&2

    # needs-clarification triage: churns stuck reason:'design-decision' tasks -- clean-state
    # requeues a degenerate "no prior context" draft (local-model forced-summary flake, not
    # a real question), archives an invalid-premise / already-done task behind a resolution-
    # signal bar (or a confident cheap-local vote), and stamps everything else for a human.
    # Runs AFTER adhoc-staleness-flag (so the flag is fresh) and skips the decompose-loop
    # subset (autoroute below owns it) + the exhausted subset (blocked-drain owns it).
    # Disable with AGENT_MANAGER_NC_TRIAGE=false.
    # (started above, in the same detached chain as adhoc-staleness-flag, right after it)

    # product_spec -> coordinator-hub bridge: brownfield product_spec only writes spec DOCS
    # (Docs/PRODUCT_SPEC.md sections). For a request that sets `buildHub: true`, once every
    # section is filled this files a coordinator hub + one child adhoc task per section so
    # the pieces actually get built. Cheap (one file read + a regex). Disable with
    # AGENT_MANAGER_PRODUCT_SPEC_TO_HUB=false.
    spec_hub_result="$(node "${PACKAGE_SRC_DIR}/product-spec-to-hub.js" 2>>"${HOME_LOGS}/product-spec-to-hub.log")"
    printf '[watchdog] product-spec-to-hub: %s\n' "$spec_hub_result" >&2

    # The file-decompose family (S4a of the hub-tasks extraction, 2026-09-24) moved to
    # agent-manager-hygiene -- docs/design-notes/hub-tasks-extraction-plan.md. Resolved by NAME via
    # resolve_plugin_root (S5a, 2026-09-25) so this keeps working regardless of how many
    # other plugins are also loaded or in what order; every invocation in this family is
    # skipped (not fatal) if the hygiene plugin isn't installed, same discipline as the
    # existing file-length-scan.js check below.
    _hygiene_src=""
    _hygiene_root="$(resolve_plugin_root "agent-manager-hygiene")"
    if [[ -n "$_hygiene_root" ]]; then
      _hygiene_src="${_hygiene_root}/src"
    fi

    # file-decompose-to-hub: a human-authored decomposition plan in
    # queue/file-decompose-requests/ (module boundaries for an oversized file) becomes a
    # coordinator hub of small, bounded "move these named symbols verbatim" tasks the local
    # model CAN do, plus a final wiring task. Disable with AGENT_MANAGER_FILE_DECOMPOSE_TO_HUB=false.
    if [[ -n "$_hygiene_src" ]] && [[ -f "${_hygiene_src}/file-decompose-to-hub.js" ]]; then
      file_decompose_result="$(node "${_hygiene_src}/file-decompose-to-hub.js" 2>>"${HOME_LOGS}/file-decompose-to-hub.log")"
      printf '[watchdog] file-decompose-to-hub: %s\n' "$file_decompose_result" >&2
    fi

    # decompose-move-determinism-backfill (2026-09-07, Grimmethy: "if we could find a way
    # to make more of this process deterministic so that the model only has to call a
    # function"): a script-extract move child minted before its symbols happened to
    # resolve cleanly (or before this mechanism existed) never gets file-decompose-to-hub's
    # own deterministicApply stamp -- it just keeps burning full LLM plan/implement passes
    # on a task shape a cheap, already-proven check would resolve for free. This re-checks
    # each un-stamped child's OWN move (not the whole hub, which can be stale once sibling
    # moves have landed) and stamps it the moment it's eligible. Disable with
    # AGENT_MANAGER_DECOMPOSE_DETERMINISM_BACKFILL=false.
    if [[ -n "$_hygiene_src" ]] && [[ -f "${_hygiene_src}/decompose-move-determinism-backfill.js" ]]; then
      determinism_backfill_result="$(node "${_hygiene_src}/decompose-move-determinism-backfill.js" 2>>"${HOME_LOGS}/decompose-move-determinism-backfill.log")"
      printf '[watchdog] decompose-move-determinism-backfill: %s\n' "$determinism_backfill_result" >&2
    fi

    # decompose-loop autoroute: a task stuck in needs-clarification/blocked with a
    # `decompose-loop` staleness flag (every draft chose "decompose", never produced pieces)
    # whose target is an OVERSIZED FILE gets an auto-authored moves[] plan (deterministic
    # symbol extraction -> the model only groups names), filed as a file-decompose request;
    # the stuck task is re-pointed at the resulting hub. One local model call per newly
    # stuck task. Disable with AGENT_MANAGER_DECOMPOSE_LOOP_AUTOROUTE=false.
    if [[ -n "$_hygiene_src" ]] && [[ -f "${_hygiene_src}/decompose-loop-autoroute.js" ]]; then
      autoroute_result="$(node "${_hygiene_src}/decompose-loop-autoroute.js" 2>>"${HOME_LOGS}/decompose-loop-autoroute.log")"
      printf '[watchdog] decompose-loop-autoroute: %s\n' "$autoroute_result" >&2
    fi

    # file-length-scan (agent-manager-hygiene): advisory only -- refreshes
    # queue/file-length-flags.json with every tracked source file over AGENT_MANAGER_MAX_FILE_LINES
    # (500). No task generation, no apply gate. Skipped if the hygiene plugin isn't installed.
    if [[ -n "$_hygiene_src" ]]; then
      _fl_scan="${_hygiene_src}/file-length-scan.js"
      if [[ -f "$_fl_scan" ]] && [[ "${AGENT_MANAGER_FILE_LENGTH_SCAN:-}" != "false" ]]; then
        fl_scan_result="$(node "$_fl_scan" 2>>"${HOME_LOGS}/file-length-scan.log")"
        printf '[watchdog] file-length-scan: %s\n' "$fl_scan_result" >&2
      fi
    fi

    # unused-export-scan (agent-manager-hygiene, 2026-09-24): refreshes
    # queue/dead-code-flags.json with low-usage export candidates for the unused_export
    # task source. Unlike file-length-scan.js above, this is O(exports x repo size) --
    # self-throttled internally to once per AGENT_MANAGER_UNUSED_EXPORT_SCAN_INTERVAL_MS
    # (default 24h) via its own isDue()/markChecked(), so it's cheap to call on every tick
    # like the others -- most calls are a no-op schedule check. Skipped if the hygiene
    # plugin isn't installed. Disable with AGENT_MANAGER_UNUSED_EXPORT_SCAN=false.
    if [[ -n "$_hygiene_src" ]]; then
      _ue_scan="${_hygiene_src}/unused-export-scan.js"
      if [[ -f "$_ue_scan" ]] && [[ "${AGENT_MANAGER_UNUSED_EXPORT_SCAN:-}" != "false" ]]; then
        ue_scan_result="$(node "$_ue_scan" 2>>"${HOME_LOGS}/unused-export-scan.log")"
        printf '[watchdog] unused-export-scan: %s\n' "$ue_scan_result" >&2
      fi
    fi

    # proactive-file-decompose-sweep (2026-09-14): decompose-loop-autoroute above only
    # reacts to an ALREADY-stuck task -- a file file-length-scan just re-flagged, with
    # nothing currently blocked on it, gets no auto-authored plan at all otherwise. Time-
    # gated to once per 24h internally (isDue/markChecked); runs the file-length-scan
    # result from THIS same tick, so it always sees fresh flags. Disable with
    # AGENT_MANAGER_PROACTIVE_FILE_DECOMPOSE=false.
    # Run DETACHED and single-instance (2026-10-17): one run is 15+ minutes of model calls, and running it inline held every other sweep in this tick behind it (the coordinator
    # sweep went ~16 minutes without a pass). The dashboard's --force start takes the same lock (python/dashboard/app.py proactive_sweep_argv), so the two can no longer overlap.
    # The sweep's own summary line now goes to its log instead of this tick's output.
    if [[ -n "$_hygiene_src" ]] && [[ -f "${_hygiene_src}/proactive-file-decompose-sweep.js" ]]; then
      start_singleton_bg "$PROACTIVE_LOCK" "${HOME_LOGS}/proactive-file-decompose-sweep.log" node "${_hygiene_src}/proactive-file-decompose-sweep.js"
    fi

    # Plugin watchdog scripts (2026-11-02, ADR-0024 interim clock hook): every enabled plugins.json entry that declares "watchdogScripts" gets those scripts run
    # once per tick, with a timeout and failure isolation, so a new plugin trigger needs no hardcoded block here. See scripts/run-plugin-watchdog-scripts.sh.
    # AGENT_MANAGER_PLUGIN_WATCHDOG_SCRIPTS=off disables.
    HOME_LOGS="$HOME_LOGS" PACKAGE_SRC_DIR="$PACKAGE_SRC_DIR" bash "${SCRIPT_DIR}/run-plugin-watchdog-scripts.sh"

    # merged-work-sweep (2026-09-18): wires verify-merged-work.js -- built 2026-09-16,
    # never previously called from anywhere -- into a periodic pass. Cheaply pre-filters
    # queue/done/ tasks claiming terminalDisposition:'merged' down to the ones whose
    # commit SHA is NOT a merge-base ancestor of current master/main, then runs the real
    # content-based check on just those and files a side-finding for a genuine 'missing'
    # or low-ratio 'partial' verdict only. Self-throttled internally via isDue/markChecked
    # (own 5-min floor, plus a persisted checked-id set so a done task is verified once
    # ever, not every tick) -- cheap to run on every watchdog tick like the sweep above.
    merged_work_result="$(node "${PACKAGE_SRC_DIR}/merged-work-sweep.js" 2>>"${HOME_LOGS}/merged-work-sweep.log")"
    printf '[watchdog] merged-work-sweep: %s\n' "$merged_work_result" >&2

    # Queue snapshot tick: rebuild the shared /dev/shm snapshot so other daemons can read
    # it via readQueueSnapshot() (which honors QUEUE_SNAPSHOT_FILE). Skipped when no
    # snapshot file path was configured (--snapshot-file CLI flag or QUEUE_SNAPSHOT_FILE
    # env var), since the default tmpfs path is only useful when a consumer expects it.
    if [[ -n "$SNAPSHOT_FILE" ]]; then
      snapshot_result="$(QUEUE_SNAPSHOT_FILE="$SNAPSHOT_FILE" node "${PACKAGE_SRC_DIR}/queue-cache.js" buildQueueSnapshot "${AGENT_MANAGER_REPO_ROOT}" 2>>"${HOME_LOGS}/queue-snapshot.log")"
      printf '[watchdog] queue-snapshot: %s\n' "$snapshot_result" >&2
    fi

    # Drift-scan (Brain Dump #83: "Reasoning tasks aren't represented in the job list...
    # make sure task visibility is a consistent part of the pipeline"). drift-scan.js
    # already existed to catch exactly this class of bug (a static list, e.g. the
    # dashboard's JOB_TYPES table, silently drifting from the live task-sources.js
    # registry) but was wired into nothing -- npm run drift-scan was the only way to run
    # it, so it caught nothing automatically and research_task shipped invisible in the
    # Job List tab for a full deployment before anyone noticed by hand. Cheap (a handful
    # of regex passes over a few static files, no LLM/network involved), so run it every
    # tick like reject-retry-check.js above rather than throttling it -- any future drift
    # then surfaces here within one tick (<=ORC_TICK_SECS) of the registration change that
    # caused it, not whenever someone next remembers to run the npm script by hand.
    drift_scan_output="$(node "${PACKAGE_SRC_DIR}/drift-scan.js" 2>>"${HOME_LOGS}/drift-scan.log")"
    drift_scan_rc=$?
    if [[ $drift_scan_rc -ne 0 ]]; then
      printf '[watchdog] drift-scan FLAGGED (see queue/drift-flags.json):\n%s\n' "$drift_scan_output" >&2
    else
      printf '[watchdog] %s\n' "$drift_scan_output" >&2
    fi

    # Uptime sampling + scheduled reports (Brain Dump: "start filing an hourly, daily and
    # weekly report into second brain... track downtimes and real time spent on junk tasks
    # vs real benefit", 2026-08-19). uptime-log.js's own header explains why THIS loop is
    # the only place a sample can be taken from: it's the one process running continuously
    # regardless of which worker/reviewer lane is up, so a gap here IS the downtime signal.
    # Pruning (dropping samples older than uptime-log.js's own MAX_LOG_AGE_DAYS) happens
    # probabilistically inside uptime-log.js's own --sample handler, not every tick --
    # pruneOldSamples rewrites the whole file, which is wasteful to do on every ~60s tick.
    node "${PACKAGE_SRC_DIR}/uptime-log.js" --sample 2>>"${HOME_LOGS}/uptime-log.log"
    system_report_output="$(node "${PACKAGE_SRC_DIR}/system-report.js" --check-due 2>>"${HOME_LOGS}/system-report.log")"
    if [[ -n "$system_report_output" ]]; then
      printf '[watchdog] %s\n' "$system_report_output" >&2
    fi

    # Daily queue/done/ archive pass (2026-08-22 production incident: done/ grew to ~3900
    # files with no rotation -- see done-archive.js's own header). Same --check-due shape
    # as system-report.js just above -- cheap every tick, the real move-files pass only
    # actually runs once per real day.
    done_archive_output="$(node "${PACKAGE_SRC_DIR}/done-archive.js" --check-due 2>>"${HOME_LOGS}/done-archive.log")"
    if [[ -n "$done_archive_output" ]]; then
      printf '[watchdog] %s\n' "$done_archive_output" >&2
    fi

    # Daily project-graph rebuild (Grimmethy, 2026-08-19: "This should be a daily task so
    # that the review steps keep up with the project" -- graph.json/community-coverage.json
    # feed arch_discovery's candidate generation, see graph_build.py's own check_due()).
    # Backgrounded, not awaited: check_due() itself returns almost instantly on every tick
    # except the rare one where a rebuild is actually due, and a real rebuild (community
    # detection plus one Ornith naming call per community) can run for MINUTES -- awaiting
    # it here would stall dead-process-check/reject-retry-check/drift-scan/pending-
    # staleness far past their own ~60s cadence. A PID lockfile guards against a slow
    # rebuild still running when the next tick fires and independently deciding the SAME
    # stale schedule state is still "due" -- without it, every ~60s tick during a multi-
    # minute rebuild would launch its own redundant, overlapping rebuild.
    GRAPH_BUILD_LOCK="${INSTANCES_DIR}/.graph-build.lock"
    if [[ -f "$GRAPH_BUILD_LOCK" ]] && kill -0 "$(cat "$GRAPH_BUILD_LOCK" 2>/dev/null)" 2>/dev/null; then
      : # a rebuild from an earlier tick is still running -- skip, don't pile up.
    else
      (
        "${SCRIPT_DIR}/../.venv/bin/python" "${SCRIPT_DIR}/../python/graph_build.py" --check-due >>"${HOME_LOGS}/graph-build.log" 2>&1
        rm -f "$GRAPH_BUILD_LOCK"
      ) &
      echo $! > "$GRAPH_BUILD_LOCK"
    fi

    # Pool sweep (2026-10-30, HUB0295): runs branch-defect-readmit-sweep.js and branch-conflict-readmit-sweep.js for each pool project, but only for a project whose inputs changed
    # (src/sweep-gate.js; fails open; AGENT_MANAGER_SWEEP_GATE=off restores every-tick runs). redo-supersede-sweep.js is global and runs once per tick above. Kill switch AGENT_MANAGER_SWEEP_POOL=false.
    AGENT_MANAGER_SWEEP_POOL=${AGENT_MANAGER_SWEEP_POOL:=true}
    if [[ "${AGENT_MANAGER_SWEEP_POOL}" == "true" ]]; then
      while IFS= read -r _pipe; do
        [[ -n "$_pipe" ]] || continue
        if sweep_gate_skips project "$_pipe"; then continue; fi
        _env_args="$(node "${PACKAGE_SRC_DIR}/pool-projects.js" --env-args "$_pipe" apply 2>/dev/null)" || true
        if [[ -z "$_env_args" ]]; then
          printf '[watchdog] skipping pool project %s -- no env args returned\n' "$_pipe" >&2
          continue
        fi
        for _sweep in branch-defect-readmit-sweep.js branch-conflict-readmit-sweep.js; do
          _sweep_output="$(env $_env_args node "${PACKAGE_SRC_DIR}/${_sweep}" 2>/dev/null)" || true
          echo "$_sweep_output" | grep -E '^(checked|observed|requeued|superseded)' | while IFS= read -r _line; do
            printf '[watchdog] %s %s %s\n' "$_pipe" "$_sweep" "$_line" >&2
          done
        done
      done < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --all 2>/dev/null)
    fi

    # Idle-pool borrowing (docs/design-notes/idle-pool-borrowing.md, step 4): housekeeping for the pool projects lanes borrow work from -- retries, hub
    # reconciliation, triage -- which the sweeps above only do for the ACTIVE project. Runs in the BACKGROUND (a pool project's sweeps take
    # tens of seconds and must never delay this tick's daemon supervision), one run at a time (flock), and each project is due at most every
    # AGENT_MANAGER_POOL_SWEEP_INTERVAL_SECS (pool-sweeps.sh). Kill switch AGENT_MANAGER_POOL_BORROW=false.
    if [[ "${AGENT_MANAGER_POOL_BORROW:-true}" != "false" ]]; then
      (
        flock -n 8 || exit 0
        mapfile -t _pool_pipes < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --all 2>>"${HOME_LOGS}/pool-sweeps.log")
        for _pipe in "${_pool_pipes[@]}"; do
          [[ -n "$_pipe" ]] || continue
          mapfile -t _pool_env < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --env-args "$_pipe" "$INSTANCES_DIR" 2>>"${HOME_LOGS}/pool-sweeps.log")
          (( ${#_pool_env[@]} > 0 )) || continue
          env "${_pool_env[@]}" bash "${SCRIPT_DIR}/pool-sweeps.sh" || true
        done
      ) 8>"${INSTANCES_DIR}/.pool-sweeps.lock" >>"${HOME_LOGS}/pool-sweeps.log" 2>&1 &
    fi

    _pending_dir="$QUEUE_DIR/pending"    # was "$AGENT_MANAGER_REPO_ROOT/_/pending" -- a stray "_/" prefix that matched neither local-worker.sh's own (also-wrong, now-fixed) path nor task-sources.js's real queue/pending convention. Now consistent with both.
    stale_count=0

    if [[ ! -d "$_pending_dir" ]]; then
        sleep "${ORC_TICK_SECS:-60}"
        continue
    fi

    # Iterate all pending .json files — null-delimited find for safety.
    now_seconds="$(date +%s)"
    processed_count=0

    while IFS= read -r -d '' file; do
        [[ "$(wc -c < "$file" 2>/dev/null || echo 0)" -gt 0 ]] || continue
        _created_at_raw="$(stat --format=%W "$file" 2>/dev/null \
                          || stat -f %m "$file" 2>/dev/null \
                          || echo "$now_seconds")"
        age=$(( now_seconds - _created_at_raw ))

        if [[ "$age" -gt ${ORC_STALE_SECS:-86400} ]]; then
            stale_count=$((stale_count + 1))
            printf '[watchdog] WARNING: %s is stale (%ds past threshold)\n' \
                "$(basename "$file")" "$age" >&2
            # Mirror PowerShell's Out-File to HOME_LOGS/stale/$id_age.txt
            mkdir -p "$HOME_LOGS/stale" 2>/dev/null || true
            printf '%s\n%s\n' "$age" "$(cat "$file" 2>/dev/null)" \
                >"$HOME_LOGS/stale/${INSTANCE_ID}_${age}s.txt"
        else
            processed_count=$((processed_count + 1))
            printf '[watchdog] %s: %ds old (ok)\n' "$(basename "$file")" "$age" >&2
        fi
    done < <(find "${_pending_dir}" -maxdepth 1 -name '*.json' \! -empty -type f \
                -print0 2>/dev/null | sort -z)    # -print0/sort -z: NUL-delimited throughout, matching the `read -r -d ''` loop below. Was plain `find | sort` (newline-delimited) feeding a NUL-delimited read -- with no NUL byte anywhere in the stream, `read -d ''` reads the ENTIRE piped output as one "line" on its first (and only) iteration, so $file became every filename joined by newlines, "$file" as a literal path never existed, `wc -c < "$file"` failed, and the loop body never ran for ANY real file, ever -- reproduced live 2026-08-14: this exact loop against 2 real dummy files still logged 0 iterations. Confirmed by every single watchdog tick this whole session logging "processed=0 stale=0" regardless of actual queue/pending/ contents.

    printf '[watchdog] %s tick result: processed=%d stale=%d\n' \
        "${INSTANCE_ID}" "$processed_count" "$stale_count" >&2
    [[ "$stale_count" -eq 0 ]] && all_clean=true || all_clean=false

    sleep "${ORC_TICK_SECS:-60}"
done
