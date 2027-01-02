#!/usr/bin/env bash
# Ornith-worker daemon: claims drafts from pending/, invokes ornith-client to plan/implement, moves draft to drafting/. Port of src/orchid-worker.ps1.

set -u                                                                              # strict mode: catch unset var typos as failure (prevents silent "working on nothing" loop that PowerShell's lack-of-modes lets slide).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"                 # locate scripts/ dir so we can reference sibling files regardless of how this script was invoked by launch.sh / user.
readonly INSTANCE_ID="${1:-worker-0}"                                              # allow override via argv; default to 'worker-0' matching PowerShell's $env:INSTANCE_ID if undefined (same convention across all 4 daemons so operator can grep logs for specific loop instance).
export AGENT_MANAGER_INSTANCE_ID="$INSTANCE_ID"                                     # so local-client.js (invoked as a node child of this process) can stamp its in-flight lock records with who's holding them -- see model-inflight-lock.js; purely diagnostic, not required for the lock's own correctness.

# --once (2026-09-20, docs/design-notes/idle-pool-borrowing.md): ONE tick, then exit with 10 (did work), 11 (did work, infra-shaped failure) or 0 (found
# nothing). It is how an idle lane BORROWS a tick from another suite project: the lane's daemon runs this same script again as a child under
# that project's env (scripts/../src/pool-projects.js --env-args), heartbeating into the lane's HOME instances dir. The child must not look like a
# second daemon, so it skips the duplicate-instance check, the "starting" heartbeat and the startup reclaim, and it never sleeps or borrows.
ONCE=false
[[ "${2:-}" == "--once" ]] && ONCE=true
# A one-shot lane (worker-once<n>) exists for ONE pinned task and only its own runner may run it (--once, LOCAL_WORKER_PIN_ONLY=1). Started any other way (the watchdog did, 2026-12-20) it would claim any task, so it stops here.
if [[ "$INSTANCE_ID" =~ ^worker-once[0-9]+$ ]] && ! { "$ONCE" && [[ "${LOCAL_WORKER_PIN_ONLY:-}" == 1 ]]; }; then printf '[worker-%s] a one-shot lane is run only by its own runner; not starting\n' "$INSTANCE_ID" >&2; exit 0; fi
# Every heartbeat this lane writes carries the DAEMON's pid (write_heartbeat_file), not a borrowed child's, so dead-process-check never sees a
# dead pid between borrowed ticks.
if ! "$ONCE"; then export AGENT_MANAGER_DAEMON_PID="$$"; fi
# Premium-only borrowed tick (2026-10-18, premium reach -- src/pool-projects.js header): the daemon runs a --once child with
# AGENT_MANAGER_PREMIUM_ONLY_TICK=true when ANOTHER registered project holds premium work and the home project holds none. Such a child
# resumes, seeds and claims premium tasks only, so it can never take (or generate) that project's regular work. Ignored without --once.
PREMIUM_ONLY=false
if "$ONCE" && [[ "${AGENT_MANAGER_PREMIUM_ONLY_TICK:-}" == "true" ]]; then PREMIUM_ONLY=true; fi
# Critical reach recursion guard: a borrowed tick must not itself borrow (nested borrowing).
CRITICAL_BORROW_TICKS=0
if "$ONCE" && [[ "${AGENT_MANAGER_CRITICAL_BORROW_TICK:-}" == "true" ]]; then CRITICAL_BORROW_TICKS=1; fi
# Exit 0 when the task file's top-level premiumPriority is true (same test as pool-projects.js hasPremium).
is_premium_file() {
  node -e 'try{process.exit(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).premiumPriority===true?0:1)}catch(e){process.exit(1)}' "$1" 2>/dev/null
}

# Move a task file into a queue folder without ever dropping it silently. If the destination already holds a file of that
# name, the incoming file is moved aside (same folder, name suffixed .collision-<UTC>-<pid>) and ONE worker-log line names both
# paths: the source is never left behind, and the existing destination file is never overwritten.
move_task_no_clobber() {
  local src="$1" dst="$2" aside
  if [[ -e "$dst" ]]; then
    aside="${dst}.collision-$(date -u +%Y%m%dT%H%M%SZ)-$$"
    if mv -- "$src" "$aside" 2>/dev/null; then
      printf '%s [worker-%s] collision: %s already exists; moved the incoming file aside to %s\n' "$(date -u +%FT%TZ)" "${INSTANCE_ID:-?}" "$src" "$aside" >> "${LOG_FILE:-/dev/stderr}"
      return 0
    fi
    printf '%s [worker-%s] collision: %s already exists and moving the incoming file aside failed; left in place\n' "$(date -u +%FT%TZ)" "${INSTANCE_ID:-?}" "$src" >> "${LOG_FILE:-/dev/stderr}"
    return 1
  fi
  mv -- "$src" "$dst"
}

# Move a task into queue/node-outbox/ WITHOUT overwriting and WITHOUT moving a colliding file aside. If the destination already exists, the source
# stays where it is (drafting/) and ONE conflict line naming the task goes to stderr; returns 1 so the caller reports no success.
move_node_outbox_or_report() {
  local src="$1" dst="$2" task="$3"
  if [[ -e "$dst" ]]; then
    printf '[worker-%s] %s NOT sent to node-outbox: %s already exists; the source stays in place for a human to check\n' "${INSTANCE_ID:-?}" "$task" "$dst" >&2
    return 1
  fi
  if mv -- "$src" "$dst"; then
    return 0
  fi
  printf '[worker-%s] %s NOT sent to node-outbox: moving %s to %s failed; the source stays in place\n' "${INSTANCE_ID:-?}" "$task" "$src" "$dst" >&2
  return 1
}

# Worker lanes are one per GPU, named for the GPU (src/lanes.js: worker-3090, worker-p40). Every
# lane claims ANY pending task by priority -- there is no reasoning/worker split (2026-09-19).
# restartTargetFor() (dead-process-check.js) restarts a lane using the same lane definition.

source "${SCRIPT_DIR}/orc-common.sh"                                               # load-shared env, validate config — fail loudly here before doing any work so user sees clear error message vs daemon silently hanging on missing repo path.
# Note: this source is idempotent-safe because orc-common sets only unset vars (so subsequent sources don't override caller's environment).

# Re-run once per tick (Workers tab per-instance model dropdown): exports LOCAL_MODEL for this
# tick from dashboard-settings.json's workerModelOverrides when the dashboard has set one for THIS
# instanceId (a bare model name; a legacy "ollama:" prefix is tolerated), else the model this
# process was launched with (effective_local_model / capture_base_local_model in
# agent-manager-common.sh), so removing an override puts the lane back. Every node call downstream
# this tick (local-draft.js, ...) inherits the exported value.
capture_base_local_model
refresh_active_model() {
  LOCAL_MODEL="$(effective_local_model "$INSTANCE_ID")"
  export LOCAL_MODEL
  HEARTBEAT_MODEL="${LOCAL_MODEL:-}"
}
refresh_active_model

# Refuse to start if a live process already holds this instanceId (agent-manager-common.sh's
# check_instance_liveness, see its own comment) -- the exact duplicate-instance race a manual
# restart racing queue-watchdog's automatic one produces, confirmed live this session (an
# EPIPE crash auto-restarted worker-1 while a second worker-1 was also started manually,
# both racing to claim from the same drafting/worker-1/ folder).
"$ONCE" || check_instance_liveness "$INSTANCE_ID" || exit 1

STARTED_AT="$(date -u '+%FT%T.%NZ' 2>/dev/null)"

# Claim-the-heartbeat-immediately fix (2026-08-25, root-caused live: a full pipeline
# restart left TWO real worker-reasoning processes alive at once, racing to claim/draft
# the SAME tasks -- one legitimately started by launch.sh, a second spawned moments later
# by queue-watchdog's dead-process-check believing the instance was dead). The gap:
# check_instance_liveness above only protects against starting a SECOND process while an
# OLD one is still alive; it does nothing once this (legitimate, sole) process has already
# started, because this script's first real write_heartbeat_file call used to happen deep
# inside the main loop below (after reclaim-orphaned-drafts and a task-sources.js
# generation pass, both real node subprocess spawns) -- easily several seconds, sometimes
# much longer under load. In that window, instances/<id>.json still holds the OLD,
# pre-restart process's heartbeat; if a graceful stop.sh shutdown (SIGTERM + up to 90s
# grace) plus this startup gap together push that heartbeat's age past
# dead-process-check.js's own 300s staleness threshold before THIS process ever gets to
# overwrite it with its own live pid, queue-watchdog's next tick has no way to tell "the
# old holder is dead" apart from "a new, legitimate holder just hasn't reported in yet" --
# it sees a stale heartbeat, confirms the OLD pid is gone (true), and spawns a replacement,
# never knowing one already exists. Writing a real heartbeat (this process's own $$, via
# write_heartbeat_file) THE MOMENT liveness is confirmed -- before any of that slower
# setup work -- closes the window: any dead-process-check tick from here on sees a fresh
# heartbeat with a genuinely alive pid and correctly leaves this instance alone.
"$ONCE" || write_heartbeat_file "$INSTANCE_ID" "starting" "$HEARTBEAT_MODEL" "" "" "$STARTED_AT"

# Graceful stop: bash defers a trapped signal until the current foreground command
# (e.g. the node local-draft.js call below) returns control to the shell, so this exits
# right after finishing whatever draft is in flight rather than mid-call -- no orphaned
# node child, no half-written task file. stop.sh's SIGTERM-then-grace-period-then-SIGKILL
# handles the case where a single call runs long enough that this isn't fast enough.
DRAFT_CHILD_PID=""
kill_draft_group() {
  if [[ -n "${DRAFT_CHILD_PID:-}" ]]; then
    kill -TERM -- "-$DRAFT_CHILD_PID" 2>/dev/null || true
    DRAFT_CHILD_PID=""
  fi
}
# A planned restart (scripts/restart-lane.sh wrote instances/<lane>.restart before its SIGTERM; HUB1316) writes status 'restarting' instead of
# 'stopped', so the watchdog (src/dead-process-check.js) starts the lane again at its next tick instead of after the 300 s stale threshold.
# The marker is left in place: the watchdog removes it when it emits the restart.
on_stop_signal() {
  kill_draft_group
  local stop_status="stopped"
  [[ -n "$INSTANCE_ID" && -f "${INSTANCES_DIR}/${INSTANCE_ID}.restart" ]] && stop_status="restarting"
  [[ -n "$INSTANCE_ID" ]] && write_heartbeat_file "$INSTANCE_ID" "$stop_status" "$HEARTBEAT_MODEL" "" "" "$STARTED_AT" 2>/dev/null || true
  printf "[worker-%s] SIGTERM/SIGINT received (%s) -- exiting after current tick.\n" "$INSTANCE_ID" "$stop_status" >&2
  exit 0
}
trap on_stop_signal TERM INT HUP
trap 'kill_draft_group' EXIT

HOME_LOGS="${HOME_LOGS:-$LOG_DIR}"                                                  # HOME_LOGS where we drop per-instance log files; same idea as PowerShell's $env:LocalStatePath/log/$env:InstanceID pattern so multiple runs don't clobber each other.
LOG_FILE="${HOME_LOGS}/local-worker-${INSTANCE_ID}.log"          # per-instance log file for daemon status; keeps logs grouped by worker so user can grep / watch progress of specific loop instance without wading through others' output (same pattern as PowerShell's `Start-Transcript -Path $logFile` per-job pattern).

# Infinite polling loop mimicking PowerShell's `while ($true) { ... Start-Sleep -Seconds 60 }` block structure exactly — same design philosophy: simple poll-and-do is easier to debug than event-driven alternatives for file-based state (which agent-manager uses exclusively, not databases or message queues that would benefit from true push mechanisms).

# Runs the plan -> implement -> critique -> (revision) passes (local-draft.js) against a
# task JSON already sitting in queue/drafting/${INSTANCE_ID}/, then files the result into
# queue/review/ or queue/blocked/. Shared by both the freshly-claimed path below and the
# leftover-drafting-file resume pass at the top of each tick -- factored out so a task
# left behind by an interrupted previous run (this worker killed/restarted mid-draft-call,
# which happened repeatedly during 2026-08-14 development) gets processed the exact same
# way a brand-new claim does, not a second, drifted copy of this logic.
process_drafting_file() {
  local wpath="$1"
  local name task_id draft_result draft_succeeded draft_blocked draft_display_model
  local resume_later=false   # set by the branches that leave the item in drafting/ for a later tick of this lane to resume
  name="$(basename "$wpath")"
  task_id="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(o.id||"")}catch(e){}' "$wpath" 2>/dev/null)"

  # On a node (src/node-pull.js), the record names the node's own checkout of the task's repo (nodeRepoPath, cloned or fetched at the claim). Draft THAT repo for this task:
  # the lane's fixed AGENT_MANAGER_REPO_ROOT is one repo, so a task of another repo was drafted with its real repo read-only, and from a stale base (2026-12-10, grimm).
  # local -x keeps the override to this function and the processes it starts; a missing or non-git path, or a worker that is not a node (no AGENT_MANAGER_NODE_ID: wok also
  # holds records a node shipped back, whose nodeRepoPath is a path on that node), leaves the lane's root unchanged.
  local node_repo_path
  node_repo_path="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(typeof o.nodeRepoPath==="string"?o.nodeRepoPath:"")}catch(e){}' "$wpath" 2>/dev/null)"
  if [[ -n "${AGENT_MANAGER_NODE_ID:-}" && -n "$node_repo_path" && "$node_repo_path" != "$AGENT_MANAGER_REPO_ROOT" ]] && git -C "$node_repo_path" rev-parse --git-dir >/dev/null 2>&1; then
    printf '%s [worker-%s] task %s: drafting in the node checkout %s (lane root %s)\n' "$(date -u +%FT%TZ)" "$INSTANCE_ID" "$task_id" "$node_repo_path" "$AGENT_MANAGER_REPO_ROOT" >> "$LOG_FILE"
    local -x AGENT_MANAGER_REPO_ROOT="$node_repo_path"
  fi
  # (end of the node checkout override)

  # Heartbeat's OWN displayed model -- deliberately NOT the same value as draft_label
  # above. Grimmethy, 2026-08-22, after being surprised Claude was rate-limited despite
  # every lane's dashboard override showing a local model: "How is claude getting rate
  # limited? It's not selected as a model to be used at all?" ... "If claude is being used
  # in the background we need to be able to see that." draft_label (labelFor() alone) is
  # right for the LOCK decision (reflects the PLAN pass, the part that can genuinely
  # contend for the local GPU) but WRONG for what a human should see here: an adhoc/
  # research task's real, expensive IMPLEMENT call always goes through Claude regardless
  # of any local-model override (local-draft.js's resolveSourceName()==='adhoc'/domain
  # 'research' bypass -- see that file's own comment), and that's exactly the spend this
  # heartbeat needs to surface, not the override that only ever governed the cheaper plan
  # pass. Recomputed fresh (not derived from draft_label) so it can never silently drift
  # from what draftAdhocImplement/draftResearchImplement will actually do.
  # 2026-09-01: the old adhoc/research "alwaysClaude" special-case is gone -- adhoc drafts
  # locally now, and research only reaches Claude when it's in AGENT_MANAGER_CLAUDE_SOURCES,
  # which labelFor() already reflects. So labelFor(t) alone is both the lock-decision label
  # AND the honest display value.
  draft_display_model="$(node -e '
    try {
      require(process.argv[1]);
      const { labelFor } = require(process.argv[2]);
      const t = JSON.parse(require("fs").readFileSync(process.argv[3], "utf8"));
      console.log(labelFor(t));
    } catch (e) { /* leave stdout empty -- the bash fallback just below covers this */ }
  ' "${PACKAGE_SRC_DIR}/task-sources.js" "${PACKAGE_SRC_DIR}/model-provider.js" "$wpath" 2>/dev/null)"
  [[ -n "$draft_display_model" ]] || draft_display_model="$HEARTBEAT_MODEL"

  # No bash-level single-flight lock around this call anymore (2026-08-22, Grimmethy:
  # "build [a real plan/implement lock split] now") -- local-draft.js's draftTask() now
  # acquires/releases the SAME real lock itself, per real local-model call, via
  # src/single-flight-lock.js (a Node-native flock fully interoperable with this script's
  # own acquire_single_flight_lock/release_single_flight_lock -- see that module's header
  # for how, and confirmed live via cross-process tests). This is not optional: if bash
  # ALSO held the lock here while the node child tries to acquire the SAME lock itself,
  # the child would deadlock waiting on a lock its own parent holds and won't release
  # until the child exits. Locking now happens ONLY inside JS, scoped to exactly the real
  # local-model calls (plan/implement/critique/revision individually) instead of the
  # whole draft call -- which is what actually fixes the original bug (an adhoc/research
  # task's long real Claude implement call no longer holds this lock at all, since only
  # its plan pass ever touches local Ornith).
  #
  # This "working"/"draft" write is immediately superseded once local-draft.js actually
  # starts a real local-model call: src/heartbeat.js + local-draft.js's own maybeLocked()
  # (2026-08-25, restoring the 2026-08-19 "queued" vs "working" distinction this comment
  # used to say was lost here) write "queued" right before blocking on the per-sub-call
  # lock and "working" (with a specific currentPass -- plan/implement/critique/revise/
  # harness-search/local-agentic) the instant it's actually acquired, from INSIDE the
  # node process, since that's the only place left that can see the real wait now that
  # locking is scoped per-sub-call instead of around the whole draft. This bash-level
  # write still matters as the FIRST heartbeat for this task (covers the window before
  # local-draft.js's own require()s even finish loading) and as the fallback for any
  # domain/branch that never calls maybeLocked at all (e.g. a fully-deterministic
  # short-circuit).
  # Branch-liveness guard (decomposed task: wire guard into local-worker.sh before
  # local-draft.js): if this task carries a branch field and that branch is DEAD (src/
  # branch-liveness-check.js -- no local ref, no origin ref, tip never merged into the
  # default branch), the draft call would run against a phantom target with unrecoverable
  # work attached. Skip the entire local-draft.js / localCall chain -- no model spend --
  # and stamp the task terminal-disposition instead. Exit 2 from the guard is an
  # OPERATIONAL error (git unavailable, bad repo path, ...) and must NOT skip the draft:
  # log a warning and continue exactly as if the guard were absent.
  task_branch="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(o.branch||"")}catch(e){}' "$wpath" 2>/dev/null)"
  if [[ -n "$task_branch" ]]; then
    liveness_rc=0
    node "${PACKAGE_SRC_DIR}/branch-liveness-check.js" --branch "$task_branch" --repo "$AGENT_MANAGER_REPO_ROOT" 2>>"$LOG_FILE" || liveness_rc=$?
    if [[ "$liveness_rc" -eq 1 ]]; then
      printf '%s [worker-%s] branch-liveness-check: branch %s is DEAD -- abandoning task %s, skipping draft (no model spend)\n' "$(date -u +%FT%TZ)" "$INSTANCE_ID" "$task_branch" "$task_id" >> "$LOG_FILE"
      printf '[worker-%s] branch-liveness-check: branch %s is dead -- abandoning task %s, draft skipped\n' "$INSTANCE_ID" "$task_branch" "$task_id" >&2
      node -e '
        try {
          const fs = require("fs");
          const p = process.argv[1];
          const o = JSON.parse(fs.readFileSync(p, "utf8"));
          const reason = `branch-liveness-check: branch ${process.argv[2]} is dead (no local ref, no origin ref, never merged) -- draft skipped, task abandoned`;
          o.terminalDisposition = "abandoned";
          o.blockedStage = "draft";
          o.blockedReason = reason;
          o.history = o.history || [];
          o.history.push({ stage: "abandoned", at: new Date().toISOString(), detail: reason });
          fs.writeFileSync(p, JSON.stringify(o, null, 2));
        } catch (e) { /* best-effort stamp -- the skip+return below still happens */ }
      ' "$wpath" "$task_branch" 2>/dev/null || true
      return 0
    elif [[ "$liveness_rc" -eq 2 ]]; then
      printf '%s [worker-%s] WARN branch-liveness-check operational error (rc=2) for branch %s -- continuing with draft as before\n' "$(date -u +%FT%TZ)" "$INSTANCE_ID" "$task_branch" >> "$LOG_FILE"
      printf '[worker-%s] WARN: branch-liveness-check operational error (rc=2) for branch %s -- continuing with draft\n' "$INSTANCE_ID" "$task_branch" >&2
    fi
  fi
  write_heartbeat_file "$INSTANCE_ID" "working" "$draft_display_model" "$task_id" "draft" "$STARTED_AT"
  draft_out="$(mktemp)"
setsid node "${PACKAGE_SRC_DIR}/local-draft.js" "$wpath" >"$draft_out" 2>>"$LOG_FILE" &
DRAFT_CHILD_PID=$!
wait "$DRAFT_CHILD_PID"; draft_rc=$?
DRAFT_CHILD_PID=""
draft_result="$(cat "$draft_out")"
rm -f "$draft_out"
  # local-draft.js prints its result as ONE JSON line on stdout. Any stray stdout line from a module it loads would make every JSON.parse below fail and
  # record a SUCCESSFUL draft as "draft call failed" (2026-09-20: a [draft-sandbox] log line did exactly that). Take the last line that looks like the
  # result; keep the raw text when none does, so a real failure still shows its message.
  draft_json_line="$(printf '%s\n' "$draft_result" | grep -E '^\{.*\}$' | tail -n 1 || true)"
  [[ -n "$draft_json_line" ]] && draft_result="$draft_json_line"
  draft_succeeded="$(echo "$draft_result" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.succeeded?"true":"false")}catch(e){console.log("false")}')"
  draft_blocked="$(echo "$draft_result" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.blocked?"true":"false")}catch(e){console.log("false")}')"
  # needs-human-decision (2026-08-24, adhoc-agentic-draft.js's RESOLUTION: needs-human-
  # decision) -- a real open product/design question, not a diff to review. Routed to
  # queue/needs-clarification/ instead of review/, same "nothing here for an automatic
  # reviewer to verify" reasoning local-draft.js's own comment documents.
  draft_needs_clarification="$(echo "$draft_result" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.needsClarification?"true":"false")}catch(e){console.log("false")}')"
  # recorded (2026-11-02): a script-handled source (src/script-handler-registry.js) finished its work and left the result on the task; nothing for a reviewer to verify.
  draft_recorded="$(echo "$draft_result" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.recorded?"true":"false")}catch(e){console.log("false")}')"

  if [[ "$draft_succeeded" == "true" && "$draft_blocked" == "true" ]]; then
    mkdir -p "${QUEUE_DIR}/blocked" >/dev/null 2>&1
    move_task_no_clobber "$wpath" "${QUEUE_DIR}/blocked/${name}"
    printf '[worker-%s] blocked %s: %s\n' "$INSTANCE_ID" "$task_id" "$draft_result" >&2
    node "$(dirname "${BASH_SOURCE[0]}")/dispatch-cleanup.js" "$task_id" >&2 || printf '[worker-%s] dispatch-queue cleanup failed for %s (entry may remain)\n' "$INSTANCE_ID" "$task_id" >&2
  elif [[ "$draft_succeeded" == "true" && "$draft_needs_clarification" == "true" ]]; then
    # A stop record (a question for a human, no diff) from a NODE worker goes to queue/node-outbox/ so src/node-package-send.js ships it to wok, which files it in its own
    # queue/needs-clarification/ and ends the lease. A wok worker files it here, as before. The is-node check runs once, in this branch.
    if node "${PACKAGE_SRC_DIR}/node-outbox.js" is-node; then
      mkdir -p "${QUEUE_DIR}/node-outbox" >/dev/null 2>&1
      if move_node_outbox_or_report "$wpath" "${QUEUE_DIR}/node-outbox/${name}" "$task_id"; then
        printf '[worker-%s] %s stopped on a node with a question, ready to send to wok: %s\n' "$INSTANCE_ID" "$task_id" "$task_id" >&2
      fi
    else
      mkdir -p "${QUEUE_DIR}/needs-clarification" >/dev/null 2>&1
      move_task_no_clobber "$wpath" "${QUEUE_DIR}/needs-clarification/${name}"
      printf '[worker-%s] %s needs a human decision -- moved to needs-clarification/\n' "$INSTANCE_ID" "$task_id" >&2
    fi
  elif [[ "$draft_succeeded" == "true" && "$draft_recorded" == "true" ]]; then
    # Recorded on a NODE: the result goes to queue/node-outbox/ so src/node-package-send.js ships it to wok, which closes the original in its queue/done/.
    # A wok worker (is-node exit 1) files it in done/ as before. concern-/question- names keep today's path. is-node is asked only for other names.
    recorded_dest="done"
    if [[ "$name" != concern-* && "$name" != question-* ]]; then
      recorded_is_node_rc=0
      node "${PACKAGE_SRC_DIR}/node-outbox.js" is-node || recorded_is_node_rc=$?
      if [[ "$recorded_is_node_rc" -eq 0 ]]; then
        recorded_dest="node-outbox"
      elif [[ "$recorded_is_node_rc" -ne 1 ]]; then
        printf '[worker-%s] node-outbox.js is-node could not be asked (exit %s) -- recorded %s stays in done/ as before\n' "$INSTANCE_ID" "$recorded_is_node_rc" "$task_id" >&2
      fi
    fi
    mkdir -p "${QUEUE_DIR}/${recorded_dest}" >/dev/null 2>&1
    recorded_moved=yes
    if [[ "$recorded_dest" == "node-outbox" ]]; then
      move_node_outbox_or_report "$wpath" "${QUEUE_DIR}/node-outbox/${name}" "$task_id" || recorded_moved=no
    else
      move_task_no_clobber "$wpath" "${QUEUE_DIR}/${recorded_dest}/${name}"
    fi
    if [[ "$recorded_moved" == "yes" ]]; then
      printf '[worker-%s] recorded %s -- script handler finished, no review needed: moved to %s/\n' "$INSTANCE_ID" "$task_id" "$recorded_dest" >&2
      node "$(dirname "${BASH_SOURCE[0]}")/dispatch-cleanup.js" "$task_id" >&2 || printf '[worker-%s] dispatch-queue cleanup failed for %s (entry may remain)\n' "$INSTANCE_ID" "$task_id" >&2
    fi
    # CEO Concerns: a concern's new state decides where it really belongs (back in pending/, waiting in concerns/, or closed in done/).
    if [[ "$name" == concern-* ]]; then
      node "${PACKAGE_SRC_DIR}/concern.js" settle "${QUEUE_DIR}/done/${name}" >&2 || printf '[worker-%s] could not place concern %s; it stays in done/ and shows on the Concerns page\n' "$INSTANCE_ID" "$task_id" >&2
    fi
    # Questions: an answered one stays in done/; a passed-up one goes back to pending/ for the next holder, or to questions/ for the owner.
    if [[ "$name" == question-* ]]; then
      node "${PACKAGE_SRC_DIR}/question.js" settle "${QUEUE_DIR}/done/${name}" >&2 || printf '[worker-%s] could not place question %s; it stays in done/ and is offered again when a lane next starts\n' "$INSTANCE_ID" "$task_id" >&2
    fi
  elif [[ "$draft_succeeded" == "true" ]] && node "${PACKAGE_SRC_DIR}/node-outbox.js" is-node; then
    # Multi-node (piece 7b): a worker on a NODE (AGENT_MANAGER_NODE_ID set and not wok) stops after the draft. The drafted record waits in queue/node-outbox/ for
    # src/node-package-send.js to ship it to wok, whose own queue/review/ runs the ordinary review, apply, verifier and merge. A wok worker never takes this branch.
    # Draft-present gate (HUB0574): only move a drafted record into node-outbox/ when it actually carries draft content. Otherwise leave it in the node's queue and log the reason.
    # Same rule as wok's intake (src/node-send-gate.js): a record the intake would refuse (HTTP 400) is blocked here with a recorded failure instead of being sent and regenerated.
    draft_content_gap="$(node "${PACKAGE_SRC_DIR}/node-send-gate.js" check "$wpath" 2>/dev/null)"
    if [[ -n "$draft_content_gap" ]]; then
      printf '[worker-%s] draft succeeded for %s but it is not ready to send to wok (%s) -- blocked on the node\n' "$INSTANCE_ID" "$task_id" "$draft_content_gap" >&2
      node "${PACKAGE_SRC_DIR}/node-send-gate.js" block "$wpath" "$draft_content_gap" 2>/dev/null || true
      mkdir -p "${QUEUE_DIR}/blocked" >/dev/null 2>&1
      move_task_no_clobber "$wpath" "${QUEUE_DIR}/blocked/${name}"
    else
      # Draft destination (AGENT_MANAGER_NODE_REVIEWS): node-review when the switch is shadow or on, else node-outbox. A failed or unknown answer is logged and files to node-outbox.
      node_dest="$(node "${PACKAGE_SRC_DIR}/node-outbox.js" draft-dest 2>/dev/null)" || node_dest=""
      case "$node_dest" in
        node-review|node-outbox) ;;
        *) printf '[worker-%s] draft-dest gave no usable folder for %s (got "%s"); filing to node-outbox\n' "$INSTANCE_ID" "$task_id" "$node_dest" >&2; node_dest="node-outbox" ;;
      esac
      mkdir -p "${QUEUE_DIR}/${node_dest}" >/dev/null 2>&1
      if [[ "$node_dest" == "node-review" ]]; then
        move_task_no_clobber "$wpath" "${QUEUE_DIR}/node-review/${name}"
        printf '[worker-%s] draft complete on a node, waiting for review on this node: %s\n' "$INSTANCE_ID" "$task_id" >&2
      elif move_node_outbox_or_report "$wpath" "${QUEUE_DIR}/node-outbox/${name}" "$task_id"; then
        printf '[worker-%s] draft complete on a node, ready to send to wok: %s\n' "$INSTANCE_ID" "$task_id" >&2
      fi
    fi
  elif [[ "$draft_succeeded" == "true" ]]; then
    mkdir -p "${QUEUE_DIR}/review" >/dev/null 2>&1
    move_task_no_clobber "$wpath" "${QUEUE_DIR}/review/${name}"
    # >&2 so a completed draft lands in the same operator log (local-worker-<lane>.log) as
    # every failure/block branch above -- matches review-runner.sh's "reviewing X" and
    # apply-task.sh's "applying X..." lines. The task JSON already carries a 'draft-done'
    # history event (src/local-draft.js concludeDraft()).
    printf '[worker-%s] draft complete, ready for review: %s\n' "$INSTANCE_ID" "$task_id" >&2
    node "$(dirname "${BASH_SOURCE[0]}")/dispatch-cleanup.js" "$task_id" >&2 || printf '[worker-%s] dispatch-queue cleanup failed for %s (entry may remain)\n' "$INSTANCE_ID" "$task_id" >&2
  elif grep -qE "the Forge family holds the GPU" <<< "$draft_result"; then
    # Forge GPU session (2026-10-14): local-client.js refused to START a model call because PromptForge holds the GPU (comfyui-lease)
    # -- src/gpu-guard.js ForgePauseError / FORGE_PAUSE_MESSAGE. This is NOT a failure of the task and NOT an outage: it is a deliberate,
    # open-ended pause (a Forge session lasts 20 min idle to 4 h), not a failure of any kind. So: no
    # draftFailureCount increment, no infra-requeue round, no block. The item stays in drafting/ and resumes through the normal
    # leftover-drafting pass once the lease clears; this tick stops claiming (TICK_HAD_INFRA_FAILURE) and the next ticks yield at the
    # top while the lease holds. Without this branch the failure counting below could permanently block a good task.
    # The pattern is the FORGE_PAUSE_MESSAGE text (pinned by src/local-client-forge-pause.test.js so the copies cannot drift).
    printf '[worker-%s] draft paused for a Forge GPU session -- not counted as a failure; %s stays in drafting/ and resumes when the lease clears\n' "$INSTANCE_ID" "$task_id" >&2
    TICK_HAD_INFRA_FAILURE=true
    resume_later=true
  elif grep -qE "cloud lane [A-Za-z0-9._-]+ is switched off: no cloud call was made" <<< "$draft_result"; then
    # Cloud lane switched off while it held this task (a pin settling, the Workers-tab switch; src/ollama-http.js cloudLaneOffError makes no call and says so).
    # That is the LANE going away, not a failure of the task and not an outage: no draftFailureCount increment, no infra-requeue round, no block, no
    # draft attempt (the pass never ran). The task goes straight back to pending/ for any lane to claim, with a history line that says why.
    # The pattern is the cloudLaneOffError message text (pinned by scripts/local-worker-lane-off-release.test.js so the two copies cannot drift).
    node -e '
      const fs = require("fs");
      const p = process.argv[1];
      try {
        const o = JSON.parse(fs.readFileSync(p, "utf8"));
        o.history = o.history || [];
        o.history.push({ stage: "requeued", at: new Date().toISOString(), detail: "released: lane switched off (" + String(process.argv[2] || "").slice(0, 160) + ") -- no draft attempt recorded, not counted against this task" });
        fs.writeFileSync(p, JSON.stringify(o, null, 2));
      } catch (e) { /* the move below still releases the task */ }
    ' "$wpath" "$draft_result"
    mkdir -p "${QUEUE_DIR}/pending" >/dev/null 2>&1
    move_task_no_clobber "$wpath" "${QUEUE_DIR}/pending/${name}"
    printf '[worker-%s] cloud lane switched off while drafting %s -- released back to pending/ (no attempt, no failure count)\n' "$INSTANCE_ID" "$task_id" >&2
    TICK_HAD_INFRA_FAILURE=true
  elif grep -qE "lane host [a-z0-9][a-z0-9-]* is paused \(site in use\): model call stopped" <<< "$draft_result"; then
    # Host pause (rx580 FF-3, owner 2026-12-09: "a force quit when someone accesses any of the hosted websites"). This lane's model runs on another
    # machine (lanes.json "node") and that machine's site came into use, so src/ollama-http.js stopped the model call (before it was written, or in flight)
    # with this message. That is the host going away for a while, not a failure of the task: no draftFailureCount, no infra-requeue round, no block, and any
    # draft attempt the stopped pass recorded is taken back off. The task goes straight back to pending/ for any lane, and the model is unloaded from the
    # host at once through the GPU arbiter (src/gpu-arbiter.js unloadLane) so the site gets the memory. The pattern is pinned to the real message by
    # scripts/local-worker-host-pause.test.js. The top-of-tick host-pause block below then keeps this lane from claiming until the host is quiet.
    node -e '
      const fs = require("fs");
      const p = process.argv[1];
      const MARK = /lane host [a-z0-9][a-z0-9-]* is paused \(site in use\): model call stopped/;
      try {
        const o = JSON.parse(fs.readFileSync(p, "utf8"));
        if (Array.isArray(o.draftAttempts)) {
          while (o.draftAttempts.length && MARK.test(JSON.stringify(o.draftAttempts[o.draftAttempts.length - 1]))) o.draftAttempts.pop();
          if (!o.draftAttempts.length) delete o.draftAttempts;
        }
        o.history = o.history || [];
        o.history.push({ stage: "requeued", at: new Date().toISOString(), detail: "released: " + String((process.argv[2].match(MARK) || [""])[0]) + " -- no draft attempt recorded, not counted against this task" });
        fs.writeFileSync(p, JSON.stringify(o, null, 2));
      } catch (e) { /* the move below still releases the task */ }
    ' "$wpath" "$draft_result"
    mkdir -p "${QUEUE_DIR}/pending" >/dev/null 2>&1
    move_task_no_clobber "$wpath" "${QUEUE_DIR}/pending/${name}"
    printf '[worker-%s] model host paused (site in use) while drafting %s -- released back to pending/ (no attempt, no failure count)\n' "$INSTANCE_ID" "$task_id" >&2
    unload_lane_model "site in use"
    TICK_HAD_INFRA_FAILURE=true
  elif quota_resume="$(printf '%s' "$draft_result" | node "${PACKAGE_SRC_DIR}/draft-quota.js" classify-and-defer "$wpath" 2>>"$LOG_FILE")"; [[ -n "$quota_resume" ]]; then
    # Rate-limit / quota (HTTP 429: hourly token budget, five-hour plan limit) -- a TEMPORARY capacity condition, not a draft failure
    # (src/draft-quota.js). classify-and-defer already wrote task.deferUntil; the item stays in drafting/ and the existing per-tick
    # leftover-drafting pass skips it until then (no new timer or poll, ADR-0024). Deliberately NO draftFailureCount increment, NO
    # infra-requeue round and NO block, so a quota window can never send the task to needs-clarification. This tick stops claiming.
    printf '[worker-%s] draft deferred on a rate limit until %s -- not counted as a failure; %s stays in drafting/\n' "$INSTANCE_ID" "$quota_resume" "$task_id" >&2
    TICK_HAD_INFRA_FAILURE=true
  else
    # Draft call itself failed (e.g. Ollama unreachable, or a real generation call timing
    # out under GPU contention) -- retry via the leftover-drafting resume pass at the top
    # of the NEXT tick, but NOT forever: bounded by DRAFT_FAILURE_RETRY_LIMIT, same
    # "bounded retries, then hold for a human" shape reject-retry-check.js's own
    # MaxOrnithRejectRetries already uses for review-stage rejections. Confirmed live
    # 2026-08-20: a single candidate stuck on repeated 240s Ollama timeouts retried every
    # tick for hours with no cap -- and because task-sources.js's hasDraftingWork counts
    # ANY file sitting in drafting/ as backlog regardless of why it's stuck there, this
    # one persistently-failing task silently starved this entire lane's future task
    # generation (including pipeline_self_audit, which only runs when this lane has
    # nothing else to do) the whole time, with no error anywhere that looked like the
    # real cause.
    printf '[worker-%s] draft call failed for %s: %s\n' "$INSTANCE_ID" "$task_id" "$draft_result" >&2
    resume_later=true   # a give-up or infra requeue below moves the file, so nothing is left to release then

    # Worker-level infra-failure backoff signal (2026-08-25, Grimmethy: "boost throughput"
    # -- see nullboiler's retry_base_delay_ms/retry_max_delay_ms/retry_jitter_ms for the
    # reference shape). Separate from, and additive to, the per-TASK draftFailureCount/
    # infraRequeueCount bookkeeping just below (which decides whether THIS task gets
    # requeued or blocked) -- this instead paces how fast THIS WORKER moves on to its next
    # claim after an infra-shaped failure. Confirmed live 2026-08-24: with no backoff here,
    # worker-1 burned through 10 different brain_dump_sort tasks over ~90 minutes, each
    # taking ~150s to time out, sleeping only the flat 1s "did work" pause between them --
    # continuously re-hammering an Ollama instance that was already struggling to load a
    # second model, the whole time. Same INFRA_FAILURE_PATTERN local-worker.sh's own
    # requeue-vs-block decision below already uses (kept in sync manually -- both are
    # small, static, rarely-changed literals; a shared source would cost more indirection
    # than it saves for two copies this short).
    #
    # 2026-09-05, Grimmethy: 27 tasks (mostly brain_dump_sort) permanently blocked on
    # "Ollama HTTP 404: model 'qwen2.5:3b' not found" -- the worker-p40/worker-reasoning-p40
    # lanes claim from the same general pool as worker-1 but talk to a DIFFERENT Ollama
    # host that never had this cheap utility model pulled onto it (see model-profile-
    # registry.js's own header for why a profile can override the model name but not which
    # host serves it). Pulling the model onto that host fixes new failures but does nothing
    # for tasks already sitting in blocked/ -- this pattern never matched "model ... not
    # found" (no "50x" in a 404, and no dedicated wording for it either), so a missing-model
    # misconfiguration on ANY lane was invisible to the exact mechanism built to survive
    # transient infra faults. `model '[^']*' not found` matches Ollama's exact error shape;
    # bounded by the same infraRequeueLimit as every other infra pattern below, so a
    # genuinely wrong/typo'd model name (not just a not-yet-pulled one) still gives up and
    # blocks permanently after a few rounds rather than retrying forever.
    # A SIGKILL'd child (chat-preempt, the Workers-tab assign-task override) leaves
    # $draft_result completely EMPTY -- no JSON, no error text, nothing for the pattern
    # match above to match against, so this case fell through both checks entirely and
    # TICK_HAD_INFRA_FAILURE never got set for it. Confirmed live 2026-09-07, Grimmethy:
    # "I was able to select the decompose task but it still doesn't seem to set it as
    # the queued task" -- the kill worked, but because this wasn't recognized as an
    # infra failure, the `for name in items` loop below did NOT stop early; it just
    # continued to whatever was next in the SAME items list this tick had already
    # captured (from before the operator's fresh pin was even written), so the pinned
    # task never got a look-in until every other candidate ahead of it in that stale
    # list had also been tried. An empty result is never a legitimate success OR a
    # legitimate "this task itself is bad" verdict -- it can only mean the process
    # never got to finish, exactly the same "stop claiming more this tick, let a fresh
    # tick re-evaluate" situation the pattern match below exists to catch.
    if [[ -z "$draft_result" ]] || grep -qEi "review-inconclusive|timed out|ECONNREFUSED|ETIMEDOUT|EPIPE|fetch failed|econnreset|socket hang up|bad gateway|service unavailable|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND|model '[^']*' not found|\b50[0-9]\b" <<< "$draft_result"; then
      TICK_HAD_INFRA_FAILURE=true
    fi

    failure_count="$(node -e '
      const fs = require("fs");
      const p = process.argv[1];
      try {
        const o = JSON.parse(fs.readFileSync(p, "utf8"));
        o.draftFailureCount = (o.draftFailureCount || 0) + 1;
        fs.writeFileSync(p, JSON.stringify(o, null, 2));
        console.log(o.draftFailureCount);
      } catch (e) { console.log(1); }
    ' "$wpath")"

    # 2026-08-24, Grimmethy: "We should ask this baseline set of questions every time one
    # of these fails instead of waiting for it to be blocked 5 times" -- caught live twice
    # this session (done-archive, self-assessed-decomposition): a task that already
    # exhausted adhoc-agentic-draft.js's OWN internal turn-budget retry (1.5x budget, once,
    # inside a single draftAdhocImplement() call -- see that file's own comment) produces a
    # blockedReason containing the literal, deterministic string "ran out of turns twice in
    # a row." Nothing about the task changes between outer attempts, so grinding through
    # DRAFT_FAILURE_RETRY_LIMIT (default 5) identical replays before giving up burns real
    # turns/spend 4 times over for zero new information -- this checks EVERY attempt (not
    # gated behind the failure-count threshold below) and short-circuits straight to
    # blocked/ on the FIRST one, distinctly labeled so it reads instantly as "structurally
    # oversized" rather than an ordinary or infra-shaped block. Every OTHER failure shape
    # (infra, generic, unknown) is untouched -- falls through to the existing unchanged
    # failure_count>=limit logic below exactly as before.
    turn_exhaustion_action="$(node -e '
      const fs = require("fs");
      const p = process.argv[1];
      const draftResult = process.argv[2];
      const TURN_EXHAUSTION_TWICE_PATTERN = /ran out of turns twice in a row/i;
      if (!TURN_EXHAUSTION_TWICE_PATTERN.test(draftResult || "")) { console.log("no"); process.exit(0); }
      let o;
      try { o = JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) { console.log("no"); process.exit(0); }
      const reason = `STRUCTURALLY OVERSIZED: draft call ran out of turns twice in a row on the very first attempt (adhoc-agentic-draft.js already retried once internally at 1.5x budget) -- a bigger budget alone will not fix this, so blocking immediately instead of grinding through ${process.env.DRAFT_FAILURE_RETRY_LIMIT || 5} identical outer retries for no new information (most recent: ${draftResult})`;
      o.blockedStage = "draft";
      o.blockedReason = reason;
      o.history = o.history || [];
      o.history.push({ stage: "blocked", at: new Date().toISOString(), detail: reason });
      fs.writeFileSync(p, JSON.stringify(o, null, 2));
      console.log("block");
    ' "$wpath" "$draft_result")"

    if [[ "$turn_exhaustion_action" == "block" ]]; then
      mkdir -p "${QUEUE_DIR}/blocked" >/dev/null 2>&1
      move_task_no_clobber "$wpath" "${QUEUE_DIR}/blocked/${name}"
      printf '[worker-%s] %s looks structurally oversized (ran out of turns twice on attempt 1) -- blocked immediately instead of retrying %s more times\n' "$INSTANCE_ID" "$task_id" "$(( ${DRAFT_FAILURE_RETRY_LIMIT:-5} - 1 ))" >&2
    elif [[ "${failure_count:-1}" -ge "${DRAFT_FAILURE_RETRY_LIMIT:-5}" ]]; then
      # 2026-08-23, Grimmethy: "draft call failed 5 times in a row... giving up rather
      # than retrying every tick forever and starving this lane" -- caught live via a
      # staleness_audit attempt on an adhoc-domain candidate that hit exactly this path,
      # itself becoming a NEW permanently-blocked task rather than ever producing a
      # report (the very thing meant to shrink the adhoc backlog was adding to it). A
      # timeout/5xx/connection failure under Ollama contention is a TRANSIENT infra
      # condition, not evidence the task itself is unfixable -- unlike a real content
      # failure (bad prompt, malformed response), 5 more identical attempts in the same
      # burst won't help, but the SAME task tried again later, after other lanes have had
      # a turn and load has settled, plausibly will. So: an infra-shaped failure gets
      # requeued to pending/ instead of permanently blocked, bounded by
      # DRAFT_INFRA_REQUEUE_LIMIT rounds (default 3, ~4x the original budget) -- mv resets
      # its mtime, so it re-enters the SAME oldest-first pending/ competition every other
      # task goes through (see task-sources.js's own mtime-sort next-task pickers) rather
      # than being retried instantly, giving Ollama real recovery time and this lane real
      # other work to do in between rounds. A non-infra failure, or an infra failure that
      # still hasn't cleared after every requeue round, still gives up exactly as before.
      action="$(node -e '
        const fs = require("fs");
        const p = process.argv[1];
        const draftResult = process.argv[2];
        const failureCount = process.argv[3];
        const infraRequeueLimit = parseInt(process.argv[4], 10) || 3;
        // 2026-09-05, Grimmethy: "investigate blocked adhoc task" -- found live, 76
        // project_search tasks permanently blocked in one shot by a ~2hr window where the
        // P40 VM Ollama endpoint was unreachable ("connect EHOSTUNREACH
        // 192.168.122.29:11434"). EHOSTUNREACH (and its network-routing-failure siblings
        // ENETUNREACH/EAI_AGAIN/ENOTFOUND) is exactly the same "cannot reach the host at
        // all" class this pattern already exists to catch, but none of the four were in
        // it -- every one of those 76 skipped the bounded-requeue path below entirely and
        // went straight to "giving up" on the very first failure_count>=limit check, even
        // though the VM was healthy again within the hour. Kept in sync with the identical
        // copies in this file own bash pre-check just above and review-runner.sh copy.
        //
        // 2026-09-05, Grimmethy: the SAME class of gap, one host over -- 27 tasks blocked
        // on "Ollama HTTP 404: model 'qwen2.5:3b' not found" from the P40 lanes, which
        // never had this cheap utility model pulled onto their own Ollama host. A missing
        // model is a config/ops problem exactly like an unreachable host, and "the model
        // was pulled 20 minutes ago" is just as real a self-clearing outage as "the VM
        // came back" -- bounded by the same infraRequeueLimit either way.
        const INFRA_FAILURE_PATTERN = /review-inconclusive|timed out|ECONNREFUSED|ETIMEDOUT|EPIPE|fetch failed|econnreset|socket hang up|bad gateway|service unavailable|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND|model \x27[^\x27]*\x27 not found|\b50[0-9]\b/i;
        // 2026-08-25, Grimmethy: found live -- a real overnight adhoc/research backlog
        // (draft calls hitting manual pause, worded to match
        // INFRA_FAILURE_PATTERN "service unavailable" on purpose -- see that module own
        // header) burned all 3 infraRequeueLimit rounds in a few hours and landed
        // permanently in blocked/, even though a manual pause is a deliberate, open-ended
        // human decision (preserve tokens until the weekly limit resets), not a transient
        // outage that either clears in minutes or never will. Checked separately, BEFORE
        // the bounded infra path, and never bounded: a paused task should sit and wait for
        // as many rounds as it takes, not get treated as unfixable just because a human
        // has not come back yet.
        const MANUAL_PAUSE_PATTERN = /manually paused/i;
        const isManualPause = MANUAL_PAUSE_PATTERN.test(draftResult || "");
        let o;
        try { o = JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) { console.log("block"); process.exit(0); }
        // 2026-08-26, Grimmethy: "we have one big problem that keeps repeating" -- caught
        // live, again: a draft call whose Node process gets killed before writing ANY
        // output (SIGKILL from a zombie-restart, an uncaught exception that crashes the
        // process outright -- see ollama-http.js own res-on-error fix for the earlier
        // incident this exact symptom already caused once) produces draftResult === "".
        // An empty string can never match INFRA_FAILURE_PATTERN -- no regex can match
        // nothing -- so this ALWAYS fell through to "genuinely failed" and permanently
        // blocked, no matter how obviously transient/external the real cause was. A
        // process producing truly zero output is itself strong evidence of an external
        // kill/crash, not a content failure the model produced -- treated as infra-shaped
        // here for exactly that reason.
        // Lane attribution (HUB0164 3/4): a failure is lane-attributable only when the module says so.
        // Any load or parse error leaves laneAttributable false, so the bounded path behaves as before.
        let laneAttributable = false;
        let laneRecorder = null;
        try {
          const attrMod = require(process.argv[5]);
          laneRecorder = attrMod.recordLaneFailure;
          laneAttributable = attrMod.classifyInfraFailure({ failureText: draftResult, laneId: process.argv[6], primaryLaneId: process.argv[7] }).laneAttributable === true;
        } catch (e) { laneAttributable = false; }
        const isInfra = INFRA_FAILURE_PATTERN.test(draftResult || "") || !(draftResult || "").trim();
        const infraRequeueCount = o.infraRequeueCount || 0;
        o.history = o.history || [];
        // 2026-11-24: a content-safety (acceptable-use) rejection is not an infra outage. Retrying the same prompt cannot succeed, so give up at once: no requeue, no infraRequeueCount increment.
        let isContentPolicy = false;
        try { isContentPolicy = require(process.argv[5].replace(/infra-attribution\.js$/, "content-policy.js")).isContentPolicyFailure(draftResult || ""); } catch (e) { isContentPolicy = false; }
        let isConfiguration = false;
        try { isConfiguration = require(process.argv[5].replace(/infra-attribution\.js$/, "configuration-failure.js")).isConfigurationFailure(draftResult || ""); } catch (e) { isConfiguration = false; console.error(`[worker] could not load configuration-failure.js (${e && e.message}) -- treating this failure as before`); }
        if (isContentPolicy) {
          o.blockedStage = "draft";
          o.blockedReason = `content-policy (needs-rewording): the model safeguards flagged this prompt under its acceptable-use policy (most recent: ${draftResult}) -- reword the prompt and resubmit; this is not an infrastructure outage and was not retried`;
          o.history.push({ stage: "blocked", at: new Date().toISOString(), detail: o.blockedReason });
          fs.writeFileSync(p, JSON.stringify(o, null, 2));
          console.log("block");
        } else if (isConfiguration) {
          o.blockedStage = "draft";
          o.blockedReason = `configuration (needs a code fix): ${draftResult} -- a configuration error that a retry cannot fix; not requeued`;
          o.history.push({ stage: "blocked", at: new Date().toISOString(), detail: o.blockedReason });
          fs.writeFileSync(p, JSON.stringify(o, null, 2));
          console.log("block");
        } else if (isManualPause) {
          o.draftFailureCount = 0;
          o.history.push({
            stage: "requeued",
            at: new Date().toISOString(),
            detail: `draft call failed ${failureCount} times in a row because Claude is manually paused -- requeued (uncapped; a manual pause is intentional and open-ended, not a bounded infra outage) instead of blocking`,
          });
          fs.writeFileSync(p, JSON.stringify(o, null, 2));
          console.log("requeue");
        } else if (laneAttributable === true) {
          // Lane-attributable infra failure: record it against the failing lane and requeue
          // without charging the task infraRequeueCount.
          try { if (laneRecorder) laneRecorder(process.argv[6], { reason: draftResult, instancesDir: process.argv[8] }); } catch (e) { /* best-effort */ }
          o.draftFailureCount = 0;
          o.history.push({
            stage: "requeued",
            at: new Date().toISOString(),
            detail: `draft call failed ${failureCount} times in a row on an infra failure attributable to lane ${process.argv[6]} (most recent: ${draftResult}) -- requeued without counting against this task`,
          });
          fs.writeFileSync(p, JSON.stringify(o, null, 2));
          console.log("requeue");
        } else if (isInfra && laneAttributable === false && infraRequeueCount < infraRequeueLimit) {
          o.infraRequeueCount = infraRequeueCount + 1;
          o.draftFailureCount = 0;
          o.history.push({
            stage: "requeued",
            at: new Date().toISOString(),
            detail: `draft call failed ${failureCount} times in a row on an apparent infra outage (most recent: ${draftResult}) -- requeued (survived outage round ${o.infraRequeueCount}/${infraRequeueLimit}) instead of permanently blocking`,
          });
          fs.writeFileSync(p, JSON.stringify(o, null, 2));
          console.log("requeue");
        } else {
          const reason = isInfra
            ? `draft call failed on an apparent infra outage that did not clear even after ${infraRequeueCount} requeue round(s) -- giving up rather than retrying forever (most recent: ${draftResult})`
            : `draft call failed ${failureCount} times in a row (most recent: ${draftResult}) -- giving up rather than retrying every tick forever and starving this lane`;
          o.blockedStage = "draft";
          o.blockedReason = reason;
          o.history.push({ stage: "blocked", at: new Date().toISOString(), detail: reason });
          fs.writeFileSync(p, JSON.stringify(o, null, 2));
          console.log("block");
        }
      ' "$wpath" "$draft_result" "$failure_count" "${DRAFT_INFRA_REQUEUE_LIMIT:-3}" "${PACKAGE_SRC_DIR}/infra-attribution.js" "$INSTANCE_ID" "${AGENT_MANAGER_PRIMARY_LANE:-worker-0}" "$INSTANCES_DIR")"

      if [[ "$action" == "requeue" ]]; then
        mkdir -p "${QUEUE_DIR}/pending" >/dev/null 2>&1
        move_task_no_clobber "$wpath" "${QUEUE_DIR}/pending/${name}"
        printf '[worker-%s] requeuing %s after %s failed draft attempts (apparent infra outage) -- back to pending/\n' "$INSTANCE_ID" "$task_id" "$failure_count" >&2
      else
        mkdir -p "${QUEUE_DIR}/blocked" >/dev/null 2>&1
        move_task_no_clobber "$wpath" "${QUEUE_DIR}/blocked/${name}"
        printf '[worker-%s] giving up on %s after %s failed draft attempts -- moved to blocked/\n' "$INSTANCE_ID" "$task_id" "$failure_count" >&2
      fi
    fi
  fi
  # A --once tick (borrowed, dispatch queue, pinned, critical, premium) is the only tick this lane runs in this project: no later tick resumes drafting/<lane>/
  # there, so a draft that only failed or was paused goes back to pending/ as this tick ends (2026-12-14: HUB0001-06 sat 36 minutes until taken by hand).
  # draftFailureCount stays on the record, so the retry limit and the infra requeue bounds still apply. A daemon's own home tick keeps the item in drafting/
  # and resumes it itself. A rate-limit deferral does not set resume_later: it waits for its stated reset.
  # This lane's pinned task is the exception: the next pinned tick resumes it, and in pending/ it would read as having left the lane (the pin settles and the lane is switched off).
  local pinned_id=''
  if "$resume_later" && "$ONCE"; then
    pinned_id="$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).taskId||"")}catch(e){}' "${AGENT_MANAGER_PINNED_LANES_DIR:-${HOME}/.local/state/agent-manager/pinned-lanes}/${INSTANCE_ID}.json" 2>/dev/null)"
  fi
  if "$resume_later" && "$ONCE" && [[ "$pinned_id" != "$task_id" && -f "$wpath" && ! -e "${QUEUE_DIR}/pending/${name}" ]]; then
    node -e '
      const fs = require("fs");
      const p = process.argv[1];
      try {
        const o = JSON.parse(fs.readFileSync(p, "utf8"));
        o.history = o.history || [];
        o.history.push({ stage: "released", at: new Date().toISOString(), detail: "released: the one-off tick of " + process.argv[2] + " ended with the draft not finished -- no later tick of that lane runs in this project to resume it. Draft result: " + (process.argv[3].trim() || "none (local-draft.js printed no result)") });
        fs.writeFileSync(p, JSON.stringify(o, null, 2));
      } catch (e) { /* the move below still releases the task */ }
    ' "$wpath" "$INSTANCE_ID" "$draft_result"
    mkdir -p "${QUEUE_DIR}/pending" >/dev/null 2>&1
    move_task_no_clobber "$wpath" "${QUEUE_DIR}/pending/${name}"
    printf '[worker-%s] one-off tick ended with %s not finished -- released back to pending/\n' "$INSTANCE_ID" "$task_id" >&2
  fi
  write_heartbeat_file "$INSTANCE_ID" "idle" "$HEARTBEAT_MODEL" "" "" "$STARTED_AT"
}

# Reclaim this instance's own orphaned claims from a prior life (2026-08-24, Grimmethy:
# found live -- 60 real tasks silently stuck in queue/drafting/worker-1/ for as long as
# ~19 hours, every one predating the current process's own start). Run ONCE, here, before
# the main loop below ever claims anything new -- at this exact moment any file already
# sitting in THIS instance's own drafting/<INSTANCE_ID>/ folder is, by definition,
# orphaned (a freshly-started process hasn't claimed anything yet). See
# reclaim-orphaned-drafts.js's own header for why dead-process-check.js's restart
# decision alone was never enough to prevent this.

# Drafts stranded in a RETIRED lane folder (the old worker-1/worker-reasoning/worker-reasoning-p40 layout) have
# no owner left; recover them too (never touches a folder whose heartbeat pid is alive).
if ! "$ONCE"; then
  node "${PACKAGE_SRC_DIR}/reclaim-orphaned-drafts.js" --retired-lanes >>"$LOG_FILE" 2>&1 || true
  reclaim_result="$(node "${PACKAGE_SRC_DIR}/reclaim-orphaned-drafts.js" "$INSTANCE_ID" 2>>"$LOG_FILE")"
else
  reclaim_result=''   # a borrowed tick never reclaims: the lane's daemon is alive, and the watchdog sweeps that project's orphans
fi
# Questions that no lane can see yet (filed before the question worker existed, or left in done/ unsettled) are offered to the lanes, once per lane start.
if ! "$ONCE"; then
  AGENT_MANAGER_PIPELINE_DIR="$PIPELINE_DIR" node "${PACKAGE_SRC_DIR}/question.js" release >>"$LOG_FILE" 2>&1 || printf '[worker-%s] could not offer the held questions to the lanes (see %s)\n' "$INSTANCE_ID" "$LOG_FILE" >&2
fi
# Plain grep on the raw JSON, not a second node subprocess -- confirmed live: a FORCE_COLOR
# set in the parent environment (this daemon inherited it from an interactive launch shell)
# made node's own console.log colorize a bare number with ANSI escape codes even though
# stdout was piped, not a TTY, which then broke the `-gt` numeric test below with a
# "syntax error: operand expected" on every single tick. grep -o on a fixed JSON key
# shape has no such failure mode.
reclaim_count="$(echo "$reclaim_result" | grep -o '"reclaimed":[0-9]*' | grep -o '[0-9]*$')"
if [[ "${reclaim_count:-0}" -gt 0 ]]; then
  printf '[worker-%s] reclaimed %s orphaned draft(s) from a prior process, sent back to the queue\n' "$INSTANCE_ID" "$reclaim_count" >&2
fi

# Consecutive-infra-failure counter for the exponential backoff at the bottom of the loop
# (2026-08-25 -- see that comment for the full incident this fixes). Declared OUTSIDE the
# loop, unlike TICK_HAD_INFRA_FAILURE below, because it must persist and grow ACROSS
# ticks for the backoff to actually lengthen; reset to 0 the moment any tick's work is
# NOT an infra failure (a real success, a non-infra block, or a genuinely idle tick).
CONSECUTIVE_INFRA_FAILURES=0
# A lane that claims nothing (operator switch off, or turned off by the cloud-agent dial) releases every item left in ITS OWN drafting folder back to
# pending/ (2026-12-02, carried by hand). Before this, "a task already in drafting/ waits there until the worker is switched back on": a cloud lane is
# normally off and comes on only for a pin, so a leftover whose draft had failed (worker-cloud2, 'Ollama endpoint http://127.0.0.1:7480 is not reachable',
# 2026-12-02 17:53Z) sat in drafting/worker-cloud2/ for 2h50m with no route to release it. Same shape as the switched-off-mid-draft release: one history
# line, a no-clobber move (an existing pending/ copy is never overwritten), no draft attempt, no failure count. Runs only at the top of an off tick, so nothing in this
# process is drafting the item.
HOST_PAUSED_TICKS=0
# unload_lane_model <why>: unload this lane's model from its own host through the GPU arbiter (src/gpu-arbiter.js unloadLane, rx580 FF-2); it logs one line
# and never fails the tick. Only lanes that name a model host (AGENT_MANAGER_LANE_NODE) ever call it.
unload_lane_model() {
  [[ -n "${AGENT_MANAGER_LANE_NODE:-}" ]] || return 0
  node -e 'require(process.argv[1]).unloadLane(process.argv[2]).then(() => {}, () => {})' "${PACKAGE_SRC_DIR}/gpu-arbiter.js" "$INSTANCE_ID" >>"$LOG_FILE" 2>&1 || true
  printf '[worker-%s] %s: asked the GPU arbiter to unload this lane'"'"'s model from its host\n' "$INSTANCE_ID" "$1" >&2
}
release_drafting_leftovers_while_off() {
  local why="$1" dir="${QUEUE_DIR}/drafting/${INSTANCE_ID}" name wpath
  # 1) Release pinned tasks that are stuck in their OWN project's drafting/<lane>/ folder
  #    (a pin to another project's lane does not put files here, but a pin to THIS lane that
  #     got mid-draft when the switch flipped does). Same release shape as the cross-project
  #     case below: one history line, a no-clobber move, no draft attempt, no failure count.
  [[ -d "$dir" ]] || return 0
  for wpath in "$dir"/*.json; do
    [[ -f "$wpath" ]] || continue
    name="$(basename "$wpath")"
    if [[ -e "${QUEUE_DIR}/pending/${name}" ]]; then
      printf '[worker-%s] %s: %s also exists in pending/ -- left in drafting/ (never overwritten)\n' "$INSTANCE_ID" "$why" "$name" >&2
      continue
    fi
    # Succeeded-draft gate (2026-12-19, adhoc-wikilink-reads-inside-code-spans-and-fenced-blocks-as-links-so-validate-and-propose-counts-are-1797596588055): a record whose last
    # history entry is a succeeded draft-attempt (status: needs-review) is NOT a leftover -- it is a finished draft waiting to be shipped to review (or, for a node-stamped task, to
    # node-outbox/). Releasing it to pending would discard the draft and force a re-draft that costs a full turn (and, in the live case, a premium Claude call that never ships).
    # Skip the release and hand it to the same destination a successful draftTask() would use.
    local target_folder="review"
    local is_node_task=false
    if node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit((o.status==="needs-review"&&Array.isArray(o.history)&&o.history.length&&o.history[o.history.length-1].stage==="draft-attempt"&&o.history[o.history.length-1].succeeded===true)?0:1)}catch(e){process.exit(1)}' "$wpath" 2>/dev/null; then
      if [[ -n "${AGENT_MANAGER_NODE_ID:-}" ]] && node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(typeof o.nodeRepoPath==="string"?0:1)}catch(e){process.exit(1)}' "$wpath" 2>/dev/null; then
        # The same destination a successful draft takes: node-review when this node reviews its own drafts, else node-outbox.
        target_folder="$(node "${PACKAGE_SRC_DIR}/node-outbox.js" draft-dest 2>/dev/null)" || target_folder=""
        [[ "$target_folder" == "node-review" ]] || target_folder="node-outbox"
        is_node_task=true
      fi
      if [[ "$is_node_task" == "false" ]]; then
        printf '[worker-%s] %s -- finished draft (%s) left in drafting/ -- shipping to %s/ instead of releasing\n' "$INSTANCE_ID" "$why" "$name" "$target_folder" >&2
        mkdir -p "${QUEUE_DIR}/${target_folder}" >/dev/null 2>&1
        move_task_no_clobber "$wpath" "${QUEUE_DIR}/${target_folder}/${name}"
      else
        printf '[worker-%s] %s -- finished draft (%s) left in drafting/ -- shipping to %s/ instead of releasing\n' "$INSTANCE_ID" "$why" "$name" "$target_folder" >&2
        mkdir -p "${QUEUE_DIR}/${target_folder}" >/dev/null 2>&1
        move_task_no_clobber "$wpath" "${QUEUE_DIR}/${target_folder}/${name}"
      fi
      continue
    fi
    node -e '
      const fs = require("fs");
      const p = process.argv[1];
      try {
        const o = JSON.parse(fs.readFileSync(p, "utf8"));
        o.history = o.history || [];
        o.history.push({ stage: "requeued", at: new Date().toISOString(), detail: "released: " + process.argv[2] + " with this item left in its drafting folder -- no draft attempt recorded, not counted as a failure" });
        fs.writeFileSync(p, JSON.stringify(o, null, 2));
      } catch (e) { /* the move below still releases the task */ }
    ' "$wpath" "$why"
    mkdir -p "${QUEUE_DIR}/pending" >/dev/null 2>&1
    move_task_no_clobber "$wpath" "${QUEUE_DIR}/pending/${name}"
    printf '[worker-%s] %s -- released leftover %s back to pending/ (no attempt, no failure count)\n' "$INSTANCE_ID" "$why" "$name" >&2
  done
  # 2) Release pinned tasks stuck in ANOTHER project's drafting/<lane>/ folder. A pin writes
  #    the task file under its OWN queueDir (the project it was pinned from), so a task pinned
  #    to THIS lane but belonging to another project sits in <other-pipeline>/queue/drafting/<lane>/.
  #    When the lane goes off, that task cannot be claimed by any lane (the pin is the only route
  #    it would ever reach this folder) and has no release path -- the requeue route refuses a
  #    drafting task, and the UI cannot reach it. Read the pin file (which we own for THIS lane),
  #    and if the pinned task is still in drafting/<lane>/ of its queueDir, move it back to
  #    pending/ and delete the pin file so the lane can be pinned again.
  local pin_dir="${AGENT_MANAGER_PINNED_LANES_DIR:-${HOME}/.local/state/agent-manager/pinned-lanes}"
  if [[ -f "${pin_dir}/${INSTANCE_ID}.json" ]]; then
    local pin_task_id pin_queue_dir pin_draft_path pin_pending_dir pin_pending_path
    pin_task_id="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(o.taskId||"")}' "${pin_dir}/${INSTANCE_ID}.json" 2>/dev/null)" || pin_task_id=""
    pin_queue_dir="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(o.queueDir||"")}' "${pin_dir}/${INSTANCE_ID}.json" 2>/dev/null)" || pin_queue_dir=""
    if [[ -n "$pin_task_id" && -n "$pin_queue_dir" ]]; then
      pin_draft_path="${pin_queue_dir}/drafting/${INSTANCE_ID}/${pin_task_id}.json"
      if [[ -f "$pin_draft_path" ]]; then
        pin_pending_dir="${pin_queue_dir}/pending"
        pin_pending_path="${pin_pending_dir}/${pin_task_id}.json"
        if [[ ! -f "$pin_pending_path" ]]; then
          node -e '
            const fs = require("fs");
            const p = process.argv[1];
            try {
              const o = JSON.parse(fs.readFileSync(p, "utf8"));
              delete o.pinnedWorker;
              o.history = o.history || [];
              o.history.push({ stage: "requeued", at: new Date().toISOString(), detail: "released: pinned task stuck in drafting/ of another project while its lane was switched off -- moved back to pending/" });
              fs.writeFileSync(p, JSON.stringify(o, null, 2));
            } catch (e) { /* the move below still releases the task */ }
          ' "$pin_draft_path"
          mkdir -p "$pin_pending_dir" >/dev/null 2>&1
          move_task_no_clobber "$pin_draft_path" "$pin_pending_path"
          printf '[worker-%s] %s -- released pinned task %s from %s/drafting/%s/ back to %s/pending/ (no attempt, no failure count)\n' "$INSTANCE_ID" "$why" "$pin_task_id" "$pin_queue_dir" "$INSTANCE_ID" "$pin_queue_dir" >&2
        fi
      fi
      # Clear the pin file: the task is no longer waiting or working for this lane.
      rm -f "${pin_dir}/${INSTANCE_ID}.json"
      printf '[worker-%s] %s -- cleared pin file for %s (task released)\n' "$INSTANCE_ID" "$why" "$INSTANCE_ID" >&2
    fi
  fi
}

SWITCHED_OFF_TICKS=0                                                     # consecutive ticks this worker has been switched off by the operator (worker_switched_off); only used to print one line on each transition
DIAL_OFF_TICKS=0                                                         # consecutive ticks this cloud lane has been turned off by the cloud-agent dial (cloud_dial_off); only used to print one line on each transition
PLAN_LIMIT_OFF_TICKS=0                                                   # consecutive ticks this cloud lane has held because its gateway is at the plan limit (cloud_plan_limited); only used to print the hold and resume lines once
LANE_RULES_STAMP="${TEMP_DIR:-${TMPDIR:-/tmp}}/lane-rules-${INSTANCE_ID}.stamp"   # reload_lane_rules (agent-manager-common.sh) re-reads this lane's taskClasses and reviews only when lanes.json is newer than this per-instance stamp; the tick is the trigger, no timer
ENDPOINT_DOWN_TICKS=0                                                    # consecutive ticks the lane's Ollama endpoint did not answer (see the circuit breaker in the main loop)
LAST_WAKE=""                                                            # how the last idle wait ended: event | timeout | sleep (see wait_for_queue_change)
WAKE_RECONCILE_HITS=0                                                    # timeout wakes that then found work: a producer changed state without announcing it in a queue directory (ADR-0024 rule 6)
LAST_TICK_START=0                                                        # epoch seconds when the current tick began (the minimum gap between idle ticks is measured from it)
LAST_TICK_START_MS=0                                                     # the same moment in ms: the waiter reports any queue entry that arrived after it (catch-up)

# Borrow a tick from another suite project (docs/design-notes/idle-pool-borrowing.md). Called only when this lane's OWN project had nothing to do this tick.
# Walks the pool in least-recently-borrowed order; the first project that yields work ends the walk. A borrowed tick does exactly ONE item (its
# task runs to the end of the pass, so active-project work arriving meanwhile waits for that one task -- the other lane can take it), then the
# lane re-checks its home project immediately -- no sleep beyond the loop's usual 1s after work -- before borrowing again. A project that had nothing is skipped for a few minutes
# (pool-projects.js --mark-empty) so an idle lane does not re-tick every empty suite project each cycle. Kill switch AGENT_MANAGER_POOL_BORROW=false.
borrow_from_pool() {
  [[ "${AGENT_MANAGER_POOL_BORROW:-true}" != "false" ]] || return 0
  local pipes=() env_args=() pipe rc
  mapfile -t pipes < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --labels 2>>"$LOG_FILE")
  for pipe in "${pipes[@]}"; do
    [[ -n "$pipe" ]] || continue
    env_args=()
    mapfile -t env_args < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --env-args "$pipe" "$INSTANCES_DIR" 2>>"$LOG_FILE")
    (( ${#env_args[@]} > 0 )) || continue
    printf '[worker-%s] home project has nothing to do -- borrowing a tick from %s\n' "$INSTANCE_ID" "$pipe"
    rc=0
    env "${env_args[@]}" bash "${SCRIPT_DIR}/local-worker.sh" "$INSTANCE_ID" --once || rc=$?
    if (( rc == 10 || rc == 11 )); then
      node "${PACKAGE_SRC_DIR}/pool-projects.js" --mark "$pipe" >>"$LOG_FILE" 2>&1 || true
      did_work=true
      if (( rc == 11 )); then TICK_HAD_INFRA_FAILURE=true; fi
      return 0
    fi
    if (( rc != 0 )); then printf '[worker-%s] borrowed tick from %s exited %s (treated as empty)\n' "$INSTANCE_ID" "$pipe" "$rc" >&2; fi
    node "${PACKAGE_SRC_DIR}/pool-projects.js" --mark-empty "$pipe" >>"$LOG_FILE" 2>&1 || true
  done
  return 0
}

source "${SCRIPT_DIR}/wake-common.sh"                                        # wait_for_queue_change (the idle wait; ADR-0024 S3), shared with review-runner.sh and apply-loop.sh

# Idle wait with the doorbell (HUB1330 3/4): when the doorbell written by scripts/queue-watch.js is fresh (mtime within 2 x REVALIDATE_MS),
# the idle lane runs the waiter with --file <doorbell> added and ORC_TICK_SECS as the timeout. A missing or stale doorbell, a failed probe,
# or lane wake off / ONCE falls back to wait_for_queue_change unchanged. A failing fresh-path waiter sleeps ORC_TICK_SECS.
doorbell_probe() {
  node -e '
    const path = require("path");
    const q = require(path.join(process.argv[1], "src", "queue-cache.js"));
    console.log(path.join(q.cacheRoot(), "doorbell-" + q.cacheIdFor(path.join(process.argv[2], "queue", "pending"))));
    console.log(q.REVALIDATE_MS);
  ' "${SCRIPT_DIR}/.." "${PIPELINE_DIR:-.}" 2>>"${LOG_FILE:-/dev/null}"
}

idle_doorbell_wait() {
  local probe db rev mtime now out reason elapsed dq_file=""
  local src="${PACKAGE_SRC_DIR:-${REPO_DIR:-.}/src}" fallback="${ORC_TICK_SECS:-60}" min_gap="${AGENT_MANAGER_WAKE_MIN_GAP_SECS:-10}"
  if [[ "${AGENT_MANAGER_LANE_WAKE:-on}" == "off" ]] || "${ONCE:-false}"; then wait_for_queue_change; return; fi
  probe="$(doorbell_probe)" || probe=""
  db="$(sed -n 1p <<<"$probe")"; rev="$(sed -n 2p <<<"$probe")"
  if [[ -z "$db" || ! "$rev" =~ ^[0-9]+$ ]]; then wait_for_queue_change; return; fi
  mtime="$(stat -c %Y -- "$db" 2>/dev/null)" || { wait_for_queue_change; return; }
  now="$(date +%s)"
  if (( (now - mtime) * 1000 > 2 * rev )); then wait_for_queue_change; return; fi
  dq_file="${AGENT_MANAGER_DISPATCH_QUEUE:-$HOME/.local/state/agent-manager/dispatch-queue.json}"
  LAST_WAKE=sleep
  if out="$(node "${src}/wait-for-change.js" --timeout "$fallback" --since "${LAST_TICK_START_MS:-0}" --subdirs "pending,adhoc" --pool-queues "${QUEUE_DIR:-}" --file "$db" --file "$dq_file" 2>>"${LOG_FILE:-/dev/null}")"; then
    reason="${out%% *}"
    case "$reason" in event|catchup|timeout|sleep) LAST_WAKE="$reason" ;; *) LAST_WAKE=sleep ;; esac
  else
    sleep "$fallback"; return
  fi
  now="$(date +%s)"; elapsed=$(( now - ${LAST_TICK_START:-0} ))
  if [[ "$min_gap" =~ ^[0-9]+$ ]] && (( elapsed < min_gap )); then sleep $(( min_gap - elapsed )); fi
}

# The pause at the end of a tick, shared by the normal tick and a tick that ended on a premium borrow (it reads did_work and
# TICK_HAD_INFRA_FAILURE and maintains CONSECUTIVE_INFRA_FAILURES, exactly as when it was inline at the bottom of the loop).
end_of_tick_pause() {
  # Idle-only backoff: only pay the full poll interval when this tick genuinely found
  # nothing to do. Previously slept the full ORC_TICK_SECS (30s) unconditionally at the
  # end of EVERY tick regardless of whether more work was sitting right there waiting --
  # confirmed live 2026-08-15: a real backlog with tasks completing in well under 30s each
  # still spent the majority of wall-clock time asleep between them, under 50% utilization.
  # A brief sleep even when work was done avoids a true zero-delay busy-loop hammering the
  # filesystem tick after tick when a large backlog is draining.
  if "$did_work" && "$TICK_HAD_INFRA_FAILURE"; then
    # Jittered exponential backoff (2026-08-25, Grimmethy: "boost throughput" -- shape
    # borrowed from nullboiler's retry_base_delay_ms=1000/retry_max_delay_ms=30000/
    # retry_jitter_ms=250, see single-flight-lock.js's per-model-lock change from the same
    # request for the sibling half of this fix). Confirmed live 2026-08-24: with the flat
    # `sleep 1` this replaces, a struggling Ollama instance got re-hammered by this same
    # worker's very next claim every ~150s (the timeout duration) for 90 minutes straight,
    # zero backoff, zero recovery room. Doubles (1s, 2s, 4s, ... capped at 30s) with each
    # consecutive infra-failure tick, plus up to 250ms of jitter so multiple lanes backing
    # off at once don't re-hammer in lockstep; resets to 0 (flat 1s again) the instant a
    # tick's work is NOT an infra failure. This only paces THIS worker's own next claim --
    # it does not change DRAFT_FAILURE_RETRY_LIMIT/DRAFT_INFRA_REQUEUE_LIMIT's existing,
    # separate give-up bounds at all.
    CONSECUTIVE_INFRA_FAILURES=$((CONSECUTIVE_INFRA_FAILURES + 1))
    backoff_secs=$((1 << (CONSECUTIVE_INFRA_FAILURES - 1)))                        # 1,2,4,8,16,32,... (bit-shift doubling)
    if (( backoff_secs > 30 )); then backoff_secs=30; fi
    jitter_ms=$((RANDOM % 250))
    sleep "${backoff_secs}.$(printf '%03d' "$jitter_ms")"
  elif "$did_work"; then
    CONSECUTIVE_INFRA_FAILURES=0
    if [[ "$LAST_WAKE" == "timeout" ]]; then
      WAKE_RECONCILE_HITS=$((WAKE_RECONCILE_HITS + 1))
      printf '[worker-%s] wake reconcile: found work after a TIMEOUT wake (hit %s) -- a queue change was not announced in a watched directory.\n' "$INSTANCE_ID" "$WAKE_RECONCILE_HITS" >&2
    fi
    LAST_WAKE=""
    sleep 1
  else
    CONSECUTIVE_INFRA_FAILURES=0
    idle_doorbell_wait
  fi
}

# Pinned-project draft (FF-1/1b, HUB1122): a lane pinned to a task whose pipeline is a DIFFERENT registered project drafts that task in that project's own
# pipeline, through one bounded --once run (src/pinned-project-draft.js draftArgv). Every skip leaves one $LOG_FILE line naming its reason: no-pin, same-project,
# empty-argv, env-empty, error. The hook never continues, exits or sleeps: it returns and the tick falls through to the lane's own seed and claim.
pinned_project_draft() {
  local pin_dir="${AGENT_MANAGER_PINNED_LANES_DIR:-${HOME}/.local/state/agent-manager/pinned-lanes}"
  if [[ ! -f "${pin_dir}/${INSTANCE_ID}.json" ]]; then printf 'pinned-draft %s: no-pin\n' "$INSTANCE_ID" >>"$LOG_FILE"; return 0; fi
  local out=() reason a=() rc=0
  mapfile -t out < <(node -e '
    const path = require("path");
    const root = process.argv[1];
    const { readPin } = require(path.join(root, "src/pinned-lane.js"));
    const { draftArgv } = require(path.join(root, "src/pinned-project-draft.js"));
    const [lane, pipe, inst] = process.argv.slice(2);
    const pin = readPin(lane);
    if (!pin || !pin.pipelineDir) console.log("no-pin");
    else if (path.resolve(pin.pipelineDir) === path.resolve(pipe)) console.log("same-project");
    else {
      let argv = null;
      try { argv = draftArgv(pin, lane, pipe, inst); } catch (e) { console.log("error"); console.error(e.message); argv = undefined; }
      if (argv === undefined) { /* error already printed */ }
      else if (!argv) console.log("empty-argv");
      else { console.log("argv"); for (const t of argv) console.log(t); }
    }
  ' "${SCRIPT_DIR}/.." "$INSTANCE_ID" "$PIPELINE_DIR" "$INSTANCES_DIR" 2>>"$LOG_FILE")
  reason="${out[0]:-error}"
  if [[ "$reason" != argv ]]; then printf 'pinned-draft %s: %s\n' "$INSTANCE_ID" "$reason" >>"$LOG_FILE"; return 0; fi
  a=("${out[@]:1}")                                   # env <tokens> bash scripts/local-worker.sh <lane> --once
  if (( ${#a[@]} < 2 )) || [[ "${a[1]}" == bash ]]; then printf 'pinned-draft %s: env-empty\n' "$INSTANCE_ID" >>"$LOG_FILE"; return 0; fi
  printf '[worker-%s] pinned task: drafting it in its own project\n' "$INSTANCE_ID"
  (cd "${SCRIPT_DIR}/.." && "${a[@]}") >>"$LOG_FILE" 2>&1 || rc=$?
  if (( rc != 0 )); then printf 'pinned-draft %s: drafted run exited %s (treated as done)\n' "$INSTANCE_ID" "$rc" >>"$LOG_FILE"; fi
  return 0
}

# Critical reach (FF-6): when the critical slot (src/critical-state.js) names a task in ANOTHER registered project, run ONE borrowed --once tick there, the way
# borrow_premium_from_projects does. Inside that tick the claim order already puts the critical task and its hub pieces first. Returns 0 when the borrowed tick did work,
# 1 otherwise (no critical task elsewhere, or it claimed nothing) so the home tick runs as usual. A slot naming home, or an empty slot, is skipped.
# Recursion guard: a borrowed tick must not itself borrow (CRITICAL_BORROW_TICKS > 0 means we are in a borrowed tick).
# Only a project with a critical task a lane can start on is visited (critical-state.js criticalTaskIsWorkable): a blocked or held one would give every lane an ordinary
# tick there at each turn and keep it from the work at home. A record that cannot be read is one log line and no visit.
borrow_critical_from_project() {
  [[ "${LOCAL_WORKER_PIN_ONLY:-}" != 1 ]] || return 1   # a pin-only tick never leaves its task for a critical one
  [[ -z "${AGENT_MANAGER_DISPATCH_TASK_ID:-}" ]] || return 1   # a dispatched tick does its one dispatched task and nothing else (no borrow, no review)
  if (( CRITICAL_BORROW_TICKS > 0 )); then printf 'critical-borrow %s: recursion guard (already in a borrowed tick)\n' "$INSTANCE_ID" >>"$LOG_FILE"; return 1; fi
  local target='' env_args=() rc=0
  target="$(node -e '
    const fs = require("fs");
    const cs = require(process.argv[1] + "/src/critical-state.js");
    const pp = require(process.argv[1] + "/src/pool-projects.js");
    const list = cs.readCriticalList(process.argv[2]);
    const home = fs.realpathSync(process.argv[2]);
    const out = [];
    const unreadable = new Map();
    for (const slot of list) {
      if (!slot || !slot.project) continue;
      const hit = pp.registeredProjects().find((p) => p.repoRoot === slot.project);
      if (!hit || out.includes(hit.pipelineDir) || fs.realpathSync(hit.pipelineDir) === home) continue;
      let reason;
      try { reason = cs.criticalTaskIsWorkable(hit.pipelineDir, slot).reason; } catch (err) { reason = "unreadable"; }
      if (reason === "workable") out.push(hit.pipelineDir);
      else if (reason === "unreadable" && !unreadable.has(hit.pipelineDir)) unreadable.set(hit.pipelineDir, slot.id);
    }
    for (const [dir, id] of unreadable) console.error("critical-borrow " + process.argv[3] + ": not visiting " + dir + ": the record of critical task " + id + " is unreadable");
    process.stdout.write(out.join("\n"));
  ' "${SCRIPT_DIR}/.." "$PIPELINE_DIR" "$INSTANCE_ID" 2>>"$LOG_FILE")" || return 1
  local -a targets=()
  local t
  mapfile -t targets <<<"$target"
  for t in "${targets[@]}"; do
    [[ -n "$t" ]] || continue
    env_args=()
    mapfile -t env_args < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --env-args "$t" "$INSTANCES_DIR" 2>>"$LOG_FILE")
    (( ${#env_args[@]} > 0 )) || continue
    printf '[worker-%s] the critical task lives in another project -- borrowing a tick from %s\n' "$INSTANCE_ID" "$t"
    CRITICAL_BORROW_TICKS=$((CRITICAL_BORROW_TICKS + 1))
    rc=0
    env "${env_args[@]}" AGENT_MANAGER_DISPATCH_TASK_ID= AGENT_MANAGER_CRITICAL_BORROW_TICK=true bash "${SCRIPT_DIR}/local-worker.sh" "$INSTANCE_ID" --once </dev/null || rc=$?
    CRITICAL_BORROW_TICKS=$((CRITICAL_BORROW_TICKS - 1))
    if (( rc == 10 )); then
      did_work=true
      return 0
    fi
    if (( rc != 0 )); then printf '[worker-%s] critical borrowed tick from %s exited %s (trying the next critical project)\n' "$INSTANCE_ID" "$t" "$rc" >&2; fi
  done
  return 1
}

# FF-12 dispatch tick (Feature Forge dispatch-queue-one-ordered-queue-...; owner 2026-12-08: "all tasks have to go through this queue, then we
# wouldn't have to worry about which project is 'active'"). Called by the daemon before premium reach and the home tick: take the next
# dispatch entry this lane can work (scripts/dispatch-claim.js -> dispatchClaimNext) and run ONE --once tick in THAT ENTRY'S OWN registered
# project (src/dispatch-tick.js --pipeline-for, then the same env as borrowing: pool-projects.js --env-args) with
# AGENT_MANAGER_DISPATCH_TASK_ID set, so that tick claims only that task. Afterwards, a task still waiting in that project's pending/ or
# adhoc/ was not claimed: its entry is released at once (src/dispatch-tick.js --release), so no lane holds an entry it is not working. An
# entry whose task is not waiting there, or is not claimable by this lane there (next-claimable-task.js under that project's env), is
# released without running a tick, and the lane goes on to the next entry in the same tick.
# Returns 0 when the dispatched tick did work (the caller ends this tick), 1 otherwise (the tick goes on in today's order).
# Skipped (return 1, today's behaviour): a lane with an active pin, a script lane (dispatchClaimNext refuses it too), a missing or
# empty queue, no eligible entry, a busy lock, an entry whose project is not registered (released), AGENT_MANAGER_DISPATCH_CLAIM=off.
# FF-13: a STALE queue (file missing or unreadable, or the overseer's last write older than DISPATCH_QUEUE_STALE_MS, default 15 min; see
# src/dispatch-tick.js --freshness) is skipped, so the lane claims in today's order (home, borrow, premium reach). One line when a stale
# episode starts and one when the queue is fresh again, not one per tick. Decided at the start of each tick; nothing here waits, sleeps or polls.
# Its lines go to stdout (the lane log), like
# the borrow lines: the seeding block's lock fd is opened inside a `{ exec ...; } 2>/dev/null` group so the silence does not stay on the whole worker.
declare -A DISPATCH_SKIP_UNTIL=()                                              # task id -> epoch until which this lane passes over that dispatch entry (FF-12)
DISPATCH_QUEUE_STALE=''                                                        # '' = not yet seen, 'yes' = in a stale episode, 'no' = fresh (FF-13)
# dispatch_claim_tick [urgent]: with 'urgent' only a pinned or critical entry is taken (src/dispatch-claim.js urgentOnly).
dispatch_claim_tick() {
  local urgent_only=false
  [[ "${1:-}" != urgent ]] || urgent_only=true
  [[ "${AGENT_MANAGER_DISPATCH_CLAIM:-on}" != "off" ]] || return 1
  dispatch_queue_fresh || return 1
  local pin_file="${AGENT_MANAGER_PINNED_LANES_DIR:-${HOME}/.local/state/agent-manager/pinned-lanes}/${INSTANCE_ID}.json"
  if [[ -f "$pin_file" ]] && [[ -n "$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).taskId||"")}catch(e){}' "$pin_file" 2>/dev/null)" ]]; then return 1; fi
  local lane_type='' entry='' task_id='' target='' env_args=() rc=0 stage='' at_home=false
  lane_type="$(node -e 'try{const l=require(process.argv[1]).laneById(process.argv[2]);if(!l||l.script===true||l.provider==="script"){process.exit(0)}console.log(l.cloud===true?"haiku":"ornith")}catch(e){}' "${PACKAGE_SRC_DIR}/lanes.js" "$INSTANCE_ID" 2>/dev/null)"
  [[ -n "$lane_type" ]] || return 1
  # Entries found not claimable in their own project are passed over for AGENT_MANAGER_DISPATCH_SKIP_SECS (default 300; 0 = this tick only), so one
  # entry this lane cannot take (a cloud pass cap, a pin to another lane, a task still in adhoc/) does not hide every entry behind it. The
  # loop below goes on to the next entry in the same tick; it ends because every entry it passes over joins the skip list.
  local skip_secs="${AGENT_MANAGER_DISPATCH_SKIP_SECS:-300}" now=0 id skip_csv=''
  [[ "$skip_secs" =~ ^[0-9]+$ ]] || skip_secs=300
  printf -v now '%(%s)T' -1
  for id in "${!DISPATCH_SKIP_UNTIL[@]}"; do
    if (( DISPATCH_SKIP_UNTIL[$id] > now )); then :; else unset 'DISPATCH_SKIP_UNTIL[$id]'; fi
  done
  while :; do
    skip_csv=''
    for id in "${!DISPATCH_SKIP_UNTIL[@]}"; do skip_csv+="${skip_csv:+,}${id}"; done
    entry="$(AGENT_MANAGER_DISPATCH_SKIP="$skip_csv" AGENT_MANAGER_DISPATCH_URGENT_ONLY="$urgent_only" node "${SCRIPT_DIR}/dispatch-claim.js" "$INSTANCE_ID" "$lane_type" 2>>"$LOG_FILE")" || entry=""
    [[ -n "$entry" ]] || return 1
    task_id="$(printf '%s' "$entry" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.taskId||"")}catch(e){}' 2>/dev/null)"
    [[ -n "$task_id" ]] || return 1
    target="$(node "${PACKAGE_SRC_DIR}/dispatch-tick.js" --pipeline-for "$entry" 2>>"$LOG_FILE")"
    at_home=false; env_args=()
    if [[ -n "$target" ]] && [[ "$(realpath -m "$target" 2>/dev/null)" == "$(realpath -m "$PIPELINE_DIR" 2>/dev/null)" ]]; then
      at_home=true                                                             # the lane's own project: its ticks run with this daemon's own env
    elif [[ -n "$target" ]]; then
      mapfile -t env_args < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --env-args "$target" "$INSTANCES_DIR" 2>>"$LOG_FILE")
    fi
    if [[ -z "$target" ]] || { ! "$at_home" && (( ${#env_args[@]} == 0 )); }; then
      dispatch_pass_over "$task_id" "names no registered project"
      continue
    fi
    if ! stage="$(node "${PACKAGE_SRC_DIR}/dispatch-tick.js" --waiting "$target" "$task_id" 2>>"$LOG_FILE")"; then
      dispatch_pass_over "$task_id" "is not waiting in $target (already taken or gone)"
      continue
    fi
    # A task still in adhoc/ is moved to pending/ by the offer itself, under the gates seeding uses (task-sources.js --promote-adhoc). One that
    # is not ready stays in adhoc/, its entry is passed over below and tried again after the skip window.
    if [[ "$stage" == adhoc ]] && env ${env_args[@]+"${env_args[@]}"} node "${PACKAGE_SRC_DIR}/task-sources.js" --promote-adhoc "$task_id" >>"$LOG_FILE" 2>&1; then
      stage=pending
      printf '[worker-%s] dispatch queue: %s was ready in adhoc/ of %s -- moved to pending/\n' "$INSTANCE_ID" "$task_id" "$target"
    fi
    # Claimable by THIS lane in that project right now? The same ranking call the claim loop uses, under that project's env.
    if [[ "$stage" != pending ]] || ! env ${env_args[@]+"${env_args[@]}"} node "${PACKAGE_SRC_DIR}/next-claimable-task.js" "$target/queue/pending" "$INSTANCE_ID" 2>>"$LOG_FILE" | grep -qxF "${task_id}.json"; then
      dispatch_pass_over "$task_id" "is not claimable by this lane in $target (queue/$stage)"
      continue
    fi
    printf '[worker-%s] dispatch queue: working %s in its own project %s (lane type %s)\n' "$INSTANCE_ID" "$task_id" "$target" "$lane_type"
    rc=0
    env ${env_args[@]+"${env_args[@]}"} AGENT_MANAGER_DISPATCH_TASK_ID="$task_id" bash "${SCRIPT_DIR}/local-worker.sh" "$INSTANCE_ID" --once || rc=$?
    stage="$(node "${PACKAGE_SRC_DIR}/dispatch-tick.js" --waiting "$target" "$task_id" 2>>"$LOG_FILE")" || stage=""
    if (( rc == 12 )); then
      # The host was short of memory, which says nothing about this task: release it WITHOUT the skip window, so it is still the first entry when the host
      # is calm. The next tick meets the same pressure check at its top and waits there.
      printf '[worker-%s] dispatch queue: %s was not started (host RAM pressure) -- released, it keeps its place\n' "$INSTANCE_ID" "$task_id"
      node "${PACKAGE_SRC_DIR}/dispatch-tick.js" --release "$task_id" "$INSTANCE_ID" >>"$LOG_FILE" 2>&1 || true
      did_work=true
      return 0
    fi
    if [[ -n "$stage" ]]; then dispatch_pass_over "$task_id" "still waits in $target/queue/$stage -- not claimed this tick"; fi
    if (( rc == 10 || rc == 11 )); then
      did_work=true
      if (( rc == 11 )); then TICK_HAD_INFRA_FAILURE=true; fi
      return 0
    fi
    # Ended without a fault and without its task: end this lane tick, so the next one takes the NEXT entry (this one is on the skip list). Going on
    # here gave the lane to home, borrowed or premium work while pinned entries waited (seen 2026-12-25: a borrowed task held the lane for over an hour).
    if (( rc == 0 )) && [[ -n "$stage" ]]; then did_work=true; return 0; fi
    if (( rc != 0 )); then printf '[worker-%s] dispatch tick in %s exited %s (continuing with the home tick)\n' "$INSTANCE_ID" "$target" "$rc"; fi
    return 1
  done
}

# A waiting critical or pinned task goes before an ordinary review (owner 2026-12-22: a waiting critical task gets the next available lane). Seen 2026-12-26: with
# LANE_DOES_REVIEW on, a lane did 24 reviews in an hour and started one build while seven pinned steps waited, because every waiting review came first.
# Asked only when home review/ holds a file; with none, the ordinary dispatch step below is reached at once. A critical draft in home review/ still goes first:
# reviewing it is the shorter way to finish critical work. Returns 0 when an urgent entry was worked (the caller ends the tick).
urgent_before_review_tick() {
  compgen -G "${QUEUE_DIR:-${PIPELINE_DIR:-}/queue}/review/*.json" >/dev/null || return 1
  if node -e 'const {pickCriticalReview}=require(process.argv[1]);const p=process.argv[2];process.exit(pickCriticalReview(p,process.argv[3],{projects:[{pipelineDir:p}]})?0:1)' "${PACKAGE_SRC_DIR}/critical-review-pick.js" "$PIPELINE_DIR" "$INSTANCES_DIR" 2>>"$LOG_FILE"; then return 1; fi
  dispatch_claim_tick urgent
}

# FF-13: 0 when the dispatch queue is fresh, 1 when stale. Logs once when a stale episode starts and once when it ends.
dispatch_queue_fresh() {
  local f='' state='' reason='' age_ms='' age=''
  f="$(node "${PACKAGE_SRC_DIR}/dispatch-tick.js" --freshness 2>>"$LOG_FILE")" || f=''
  read -r state reason age_ms <<<"$f"
  if [[ "$state" == fresh ]]; then
    if [[ "$DISPATCH_QUEUE_STALE" == yes ]]; then
      printf '[worker-%s] dispatch queue fresh again (%sm old), using the queue\n' "$INSTANCE_ID" "$(( ${reason:-0} / 60000 ))"
    fi
    DISPATCH_QUEUE_STALE=no
    return 0
  fi
  if [[ "$DISPATCH_QUEUE_STALE" != yes ]]; then
    case "$reason" in
      old) age="$(( ${age_ms:-0} / 60000 ))m old" ;;
      '') age='unknown (freshness check failed)' ;;
      *) age="$reason" ;;
    esac
    printf '[worker-%s] dispatch queue stale: %s, using home order\n' "$INSTANCE_ID" "$age"
  fi
  DISPATCH_QUEUE_STALE=yes
  return 1
}

# Release this lane's claim on a dispatch entry it is not working, say why in the lane log, and pass the entry over for the skip window.
dispatch_pass_over() {
  local task_id="$1" why="$2" until_s=0
  printf '[worker-%s] dispatch queue: %s %s -- released\n' "$INSTANCE_ID" "$task_id" "$why"
  node "${PACKAGE_SRC_DIR}/dispatch-tick.js" --release "$task_id" "$INSTANCE_ID" >>"$LOG_FILE" 2>&1 || true
  printf -v until_s '%(%s)T' -1
  # A skip window of 0 still passes the entry over for the rest of THIS tick (one second), so the loop above always ends.
  DISPATCH_SKIP_UNTIL[$task_id]=$(( until_s + ${skip_secs:-300} + 1 ))
}

# Premium reach (2026-10-18, Grimmethy: "premium priority tasks happen regardless of what project repo is currently selected (currently
# selected repo still wins the tie)"). Called by the daemon BEFORE its home tick: when the home project has no premium work for this lane
# and another registered project (pooled or not) does, run ONE premium-only --once tick there (least-recently-premium-borrowed first) and
# return 0; the caller then ends this tick. A project whose tick took nothing (e.g. the task is restricted to another lane) is backed off for
# this lane. Every premium borrow is a 'premium-borrow' event in the HOME pipeline history. Kill switch AGENT_MANAGER_PREMIUM_REACH=false.
# Premium share (2026-11-29): with premium work at home the tie never ended and other projects' premium tasks were never claimed, so
# every Nth premium turn of a lane now goes to another project (see src/premium-share.js).
borrow_premium_from_projects() {
  [[ "${AGENT_MANAGER_PREMIUM_REACH:-true}" != "false" ]] || return 1
  local pipes=() env_args=() pipe rc why='home has no premium work'
  if node "${PACKAGE_SRC_DIR}/pool-projects.js" --has-premium "$PIPELINE_DIR" worker "$INSTANCE_ID" 2>>"$LOG_FILE"; then
    # The home project has premium work for this lane: it wins the tie and the home tick takes it, except on every Nth premium turn, which
    # goes to another project that has premium work too (src/premium-share.js; AGENT_MANAGER_PREMIUM_SHARE_EVERY, default 3, 0 = never).
    node "${PACKAGE_SRC_DIR}/premium-share.js" --turn "$PIPELINE_DIR" "$INSTANCE_ID" 2>>"$LOG_FILE" || return 1
    why='shared premium turn (home has premium work too)'
  fi
  mapfile -t pipes < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --premium-projects worker "$INSTANCE_ID" 2>>"$LOG_FILE")
  for pipe in "${pipes[@]}"; do
    [[ -n "$pipe" ]] || continue
    env_args=()
    mapfile -t env_args < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --env-args "$pipe" "$INSTANCES_DIR" 2>>"$LOG_FILE")
    (( ${#env_args[@]} > 0 )) || continue
    printf '[worker-%s] %s -- borrowing a PREMIUM tick from %s\n' "$INSTANCE_ID" "$why" "$pipe"
    rc=0
    env "${env_args[@]}" AGENT_MANAGER_PREMIUM_ONLY_TICK=true bash "${SCRIPT_DIR}/local-worker.sh" "$INSTANCE_ID" --once || rc=$?
    if (( rc == 10 || rc == 11 )); then
      node "${PACKAGE_SRC_DIR}/pool-projects.js" --mark-premium "$pipe" worker "$PIPELINE_DIR" "$INSTANCE_ID" >>"$LOG_FILE" 2>&1 || true
      did_work=true
      if (( rc == 11 )); then TICK_HAD_INFRA_FAILURE=true; fi
      return 0
    fi
    if (( rc != 0 )); then printf '[worker-%s] premium tick from %s exited %s (treated as empty)\n' "$INSTANCE_ID" "$pipe" "$rc" >&2; fi
    node "${PACKAGE_SRC_DIR}/pool-projects.js" --mark-premium-empty "$pipe" worker "$INSTANCE_ID" >>"$LOG_FILE" 2>&1 || true
  done
  return 1
}

while :; do                                                                     # `while :; do` is bash idiom for 'true/forever' loop — equivalent of PowerShell's `while ($true)` syntax we're matching here. Bash doesn't have boolean literals natively so ':' (the POSIX-no-op command that always returns 0=success) serves as the true condition in loops like this one; identical semantic meaning in practice to while-true block we use elsewhere.
  LAST_TICK_START="$(date +%s)"; LAST_TICK_START_MS="$(date +%s%3N)"
  did_work=false                                                                 # tracks whether this tick actually processed anything -- drives the idle-only backoff at the bottom of the loop (see its own comment). Reset fresh every tick.
  TICK_HAD_INFRA_FAILURE=false                                                   # set by process_drafting_file (a global, not a subshell -- it's called directly) when this tick's draft call failed on an apparent infra outage. Drives the backoff decision below, separate from did_work.

  # Operator switch (Workers tab toggle, src/worker-switch.js). A worker switched off claims, resumes and borrows NOTHING, but stays alive and heartbeats status
  # "disabled", so the watchdog leaves it alone and the claim loop treats the lane as not alive (capability-routing.js laneAliveFromHeartbeat), never as a place
  # a task can be steered to. Checked FIRST each tick: a task left in this worker's drafting/ goes back to pending/ (release_drafting_leftovers_while_off),
  # and a task that is mid-flight when the switch flips finishes first (the check is once per tick).
  if worker_switched_off "$INSTANCE_ID"; then
    if (( SWITCHED_OFF_TICKS == 0 )); then
      printf '[worker-%s] %s\n' "$INSTANCE_ID" "$(worker_switch_message "$INSTANCE_ID")" >&2
    fi
    SWITCHED_OFF_TICKS=$((SWITCHED_OFF_TICKS + 1))
    release_drafting_leftovers_while_off "lane switched off by the operator"
    write_heartbeat_file "$INSTANCE_ID" "disabled" "$HEARTBEAT_MODEL" "" "" "$STARTED_AT"
    if "$ONCE"; then exit 0; fi
    sleep "${AGENT_MANAGER_SWITCHED_OFF_PAUSE_S:-${ORC_TICK_SECS:-30}}"     # orc-common.sh pins ORC_TICK_SECS to 30; this knob exists so a test can poll fast
    continue
  fi
  if (( SWITCHED_OFF_TICKS > 0 )); then
    printf '[worker-%s] switched back on after %s tick(s) off; resuming.\n' "$INSTANCE_ID" "$SWITCHED_OFF_TICKS" >&2
    SWITCHED_OFF_TICKS=0
  fi
  # Cloud-agent dial (src/cloud-dial.js): a cloud lane ranked past the dial count claims nothing this tick, like a switched-off worker; a task already in drafting/ finishes first. Heartbeat
  # status disabled with pass "dial" (so the Workers tab can tell it from the operator switch). No dial file (today) = this block never fires and spawns nothing.
  if cloud_dial_off "$INSTANCE_ID"; then
    if (( DIAL_OFF_TICKS == 0 )); then
      printf '[worker-%s] turned off by the cloud-agent dial -- claiming nothing until the dial is raised.\n' "$INSTANCE_ID" >&2
    fi
    DIAL_OFF_TICKS=$((DIAL_OFF_TICKS + 1))
    release_drafting_leftovers_while_off "lane turned off by the cloud-agent dial"
    write_heartbeat_file "$INSTANCE_ID" "disabled" "$HEARTBEAT_MODEL" "" "dial" "$STARTED_AT"
    if "$ONCE"; then exit 0; fi
    sleep "${AGENT_MANAGER_SWITCHED_OFF_PAUSE_S:-${ORC_TICK_SECS:-30}}"
    continue
  fi
  if (( DIAL_OFF_TICKS > 0 )); then
    printf '[worker-%s] the cloud-agent dial now includes this lane after %s tick(s) off; resuming.\n' "$INSTANCE_ID" "$DIAL_OFF_TICKS" >&2
    DIAL_OFF_TICKS=0
  fi
  # Host pause (rx580 FF-3): this lane's model runs on another machine (lanes.json "node") whose site is in use right now (src/host-pause.js reads that
  # node's heartbeat in wok's node registry). Claim, resume and borrow NOTHING; a task left in this lane's drafting/ goes back to pending/ uncounted, and on
  # the first such tick the model is unloaded from the host (src/gpu-arbiter.js unloadLane). Heartbeat status disabled with pass "site-in-use" so the
  # Workers tab can say why. When the host has been quiet for its idle window (10 minutes on grimm, FF-1) the pause clears there and this lane resumes.
  if host_pause_info="$(node "${PACKAGE_SRC_DIR}/host-pause.js" lane "$INSTANCE_ID" 2>/dev/null)"; then
    if (( HOST_PAUSED_TICKS == 0 )); then
      printf '[worker-%s] paused: model host site in use %s -- claiming nothing until it is quiet\n' "$INSTANCE_ID" "$host_pause_info" >&2
      unload_lane_model "site in use"
    fi
    HOST_PAUSED_TICKS=$((HOST_PAUSED_TICKS + 1))
    release_drafting_leftovers_while_off "model host paused (site in use)"
    write_heartbeat_file "$INSTANCE_ID" "disabled" "$HEARTBEAT_MODEL" "" "site-in-use" "$STARTED_AT"
    if "$ONCE"; then exit 0; fi
    sleep "${AGENT_MANAGER_SWITCHED_OFF_PAUSE_S:-${ORC_TICK_SECS:-30}}"
    continue
  fi
  if (( HOST_PAUSED_TICKS > 0 )); then
    printf '[worker-%s] model host quiet again after %s tick(s) paused; resuming.\n' "$INSTANCE_ID" "$HOST_PAUSED_TICKS" >&2
    HOST_PAUSED_TICKS=0
  fi
  # Plan-limit hold (src/cloud-plan-limit.js): a cloud lane whose cloud-providers gateway is at its plan limit claims nothing this tick -- no claim, no resume, no review (cloud_take_review below
  # runs after this) -- instead of claiming a task, getting HTTP 429 and parking it as deferred until the window resets. Heartbeat status disabled with pass "planlimit" (the Workers tab can
  # tell it from the operator switch and the dial). Only a worker-cloud / worker-cloudN instance is ever asked, and an unreachable or unclear gateway counts as NOT limited (fails open).
  if [[ "$INSTANCE_ID" =~ ^worker-cloud[0-9]*$ ]] && cloud_plan_limited "${OLLAMA_URL:-}"; then
    if (( PLAN_LIMIT_OFF_TICKS == 0 )); then
      printf '[worker-%s] gateway is at its plan limit (%s) -- claiming nothing until it lifts.\n' "$INSTANCE_ID" "${CLOUD_PLAN_LIMIT_NOTE:-until unknown}" >&2
    fi
    PLAN_LIMIT_OFF_TICKS=$((PLAN_LIMIT_OFF_TICKS + 1))
    write_heartbeat_file "$INSTANCE_ID" "disabled" "$HEARTBEAT_MODEL" "" "planlimit" "$STARTED_AT"
    if "$ONCE"; then exit 0; fi
    sleep "${AGENT_MANAGER_SWITCHED_OFF_PAUSE_S:-${ORC_TICK_SECS:-30}}"
    continue
  fi
  if (( PLAN_LIMIT_OFF_TICKS > 0 )); then
    printf '[worker-%s] gateway plan limit lifted after %s tick(s) held; resuming.\n' "$INSTANCE_ID" "$PLAN_LIMIT_OFF_TICKS" >&2
    PLAN_LIMIT_OFF_TICKS=0
  fi
  reload_lane_rules "$INSTANCE_ID" || true                                      # a lanes.json edit (taskClasses, reviews) reaches this running worker without a restart; no node spawn while lanes.json is unchanged, and a failure never stops the tick. Sets LANE_RULES_TASK_CLASSES / LANE_RULES_REVIEWS for later pieces; nothing reads them yet.
  refresh_active_model                                                          # pick up a dashboard model-override change (or its removal) before this tick does any real work -- see the function's own comment above the loop.
  printf '[worker-%s] tick at %s — searching for new drafts...\n' "$INSTANCE_ID" "$(date -u '+%FT%T.%NZ' 2>/dev/null)"    # status message at top of each iteration — same information PowerShell's Write-Verbose emits but using printf for format-safety (avoids issues if variable contents include '%' characters which would be interpreted as string-formatting directives by `echo -e` on some systems, breaking log output).
  write_heartbeat_file "$INSTANCE_ID" "idle" "$HEARTBEAT_MODEL" "" "" "$STARTED_AT"   # so the dashboard's Workers tab sees this instance exists even on a tick that claims nothing -- previously never called anywhere in this script, which is why no workers ever showed up regardless of whether the process was alive.

  if borrow_critical_from_project; then end_of_tick_pause; continue; fi   # FF-6: a critical task in another project is claimed first (one borrowed tick)
  mkdir -p "$HOME_LOGS" 2>/dev/null                                              # ensure base home logs dir exists — PowerShell's New-Item creates the folder automatically when it doesn't exist (we mirror that behavior explicitly here because bash's redirection won't auto-create parent dirs the way PS does).
  [[ -r "$HOME_LOGS" ]]                                                          || mkdir -p "$HOME_LOGS"                  # ensure log dir exists (might not have been created yet between launch.sh running and this script actually reaching this step). Same pattern as PowerShell's `$logFolder = if (-not (Test-Path $dir)) { New-Item ... } else { $dir }` conditional creation block which is what we're replacing with simpler shell here.

  # Yield this tick while PromptForge holds the GPU (comfyui-lease).
  if comfyui_lease_held "${OLLAMA_URL:-http://localhost:11434}"; then
    printf '[worker-%s] yielding this tick -- PromptForge holds the GPU (comfyui-lease).\n' "$INSTANCE_ID" >&2
    lane_note_gpu_pause "$INSTANCE_ID" "$HEARTBEAT_MODEL" "$STARTED_AT"   # heartbeat says "paused" (Workers tab) and remembers to warm the model up afterwards
    if "$ONCE"; then exit 0; fi
    sleep "${ORC_TICK_SECS:-30}"
    continue
  fi
  lane_warm_after_pause "$INSTANCE_ID" "$HEARTBEAT_MODEL" "$STARTED_AT"   # no-op unless the lease was just released: reload the model before claiming

  # A lane switched on for one pinned task turns itself off as soon as that task has left it (cloud_settle_pin, src/pinned-lane-cli.js settle). Settle FIRST
  # so an endpoint-down or RAM-yield tick still clears the pin before any other work runs -- the lane must not claim anything while a pin is pending.
  cloud_settle_pin "$INSTANCE_ID"

  # Endpoint circuit breaker (2026-10-23, Grimmethy: the rx580 lane sat idle for 12 h after grimm hard-reset and its Ollama never came back; "this is a recurring
  # event"). While this lane's Ollama endpoint does not answer, claim and resume NOTHING: every draft would fail identically, burn the task's infra requeue
  # rounds and park it in blocked/ (540 failed ticks and six parked tasks that night). Wait and re-probe instead; the heartbeat says why (pass
  # 'endpoint-unreachable'), the log says it on the first down tick and every 20th. AGENT_MANAGER_ENDPOINT_PROBE=off disables it (the sandbox tests point the
  # endpoint at a closed port on purpose). A borrowed --once child just exits: its daemon already probed this same endpoint at the top of its own tick.
  if [[ "${AGENT_MANAGER_ENDPOINT_PROBE:-on}" != "off" ]] && ! ollama_endpoint_reachable "${OLLAMA_URL:-http://localhost:11434}"; then
    ENDPOINT_DOWN_TICKS=$((ENDPOINT_DOWN_TICKS + 1))
    if (( ENDPOINT_DOWN_TICKS == 1 || ENDPOINT_DOWN_TICKS % 20 == 0 )); then
      printf '[worker-%s] Ollama endpoint %s is not answering (tick %s of the outage) -- claiming nothing until it does.\n' "$INSTANCE_ID" "${OLLAMA_URL:-http://localhost:11434}" "$ENDPOINT_DOWN_TICKS" >&2
    fi
    write_heartbeat_file "$INSTANCE_ID" "idle" "$HEARTBEAT_MODEL" "" "endpoint-unreachable" "$STARTED_AT"
    if "$ONCE"; then exit 0; fi
    sleep "${AGENT_MANAGER_ENDPOINT_DOWN_PAUSE_S:-${ORC_TICK_SECS:-30}}"          # orc-common.sh pins ORC_TICK_SECS to 30; this knob exists so the test can poll fast
    continue
  fi
  if (( ENDPOINT_DOWN_TICKS > 0 )); then
    printf '[worker-%s] Ollama endpoint %s answers again after %s tick(s); resuming.\n' "$INSTANCE_ID" "${OLLAMA_URL:-http://localhost:11434}" "$ENDPOINT_DOWN_TICKS" >&2
    ENDPOINT_DOWN_TICKS=0
  fi

  # Yield this tick while host RAM is exhausted (mem-guard.js; asks ComfyUI to unload first).
  if mem_pressure_high; then
    printf '[worker-%s] yielding this tick -- host RAM pressure (see mem-guard in the log).\n' "$INSTANCE_ID" >&2
    write_heartbeat_file "$INSTANCE_ID" "paused" "$HEARTBEAT_MODEL" "" "ram" "$STARTED_AT"   # status paused, pass ram: the Workers tab and the cloud-dial counts can tell a RAM hold from a GPU-session pause (pass gpu-session) and from idle
    if "$ONCE" && [[ -n "${AGENT_MANAGER_DISPATCH_TASK_ID:-}" ]]; then exit 12; fi   # tells dispatch_claim_tick: the host paused, the task was not looked at
    if "$ONCE" && [[ "${LOCAL_WORKER_PIN_ONLY:-}" != 1 ]]; then exit 0; fi   # a one-shot lane has one task and no later tick: it waits out the pressure (its runner bounds the wait)
    sleep "${ORC_TICK_SECS:-30}"
    continue
  fi

  if ! "$ONCE" && ! "$PREMIUM_ONLY" && urgent_before_review_tick; then end_of_tick_pause; continue; fi   # a pinned or critical task before an ordinary review

  # Node review (node_review_tick, scripts/agent-manager-common.sh; AGENT_MANAGER_NODE_REVIEWS, off by default): it never ends the tick.
  if ! "$PREMIUM_ONLY"; then node_review_tick "$INSTANCE_ID"; fi

  # Cloud agents review before they draft (cloud_take_review, scripts/agent-manager-common.sh): when queue/review/ holds an item no live reviewer has claimed, this cloud lane
  # reviews ONE item and ends the tick; when every waiting review is already claimed (or there is none) it goes on to draft. A premium-only borrowed tick never reviews.
  if ! "$PREMIUM_ONLY" && [[ -z "${AGENT_MANAGER_DISPATCH_TASK_ID:-}" ]] && cloud_take_review "$INSTANCE_ID"; then
    did_work=true
    if "$ONCE"; then exit 10; fi
    end_of_tick_pause
    continue
  fi

  # A non-cloud lane does ONE review as a task when AGENT_MANAGER_LANE_DOES_REVIEW is exactly 'true' (lane_take_review, scripts/agent-manager-common.sh); off by default.
  if ! "$PREMIUM_ONLY" && [[ -z "${AGENT_MANAGER_DISPATCH_TASK_ID:-}" ]] && lane_take_review "$INSTANCE_ID"; then
    did_work=true
    if "$ONCE"; then exit 10; fi
    end_of_tick_pause
    continue
  fi

  # GPU headroom check -- before spending any real model call this tick, see whether the
  # GPU actually has room for it and, if not, ask TheAgent to stop a known idle app
  # (ComfyUI/n8n) sitting on VRAM this pipeline doesn't need but isn't using either. Best
  # effort and always exits 0 (see gpu-guard.js's own header) -- a check failing here must
  # never block the tick, same treatment task-sources.js's call below already gets.
  # Confirmed live 2026-08-16: ComfyUI, not run in hours, left 23013/24576MB VRAM used --
  # every ornithCall this tick would have timed out at 240s with no indication why.
  node "${PACKAGE_SRC_DIR}/gpu-guard.js" >>"$LOG_FILE" 2>&1 || true

  # Premium reach: another project's premium task goes before this lane's home REGULAR work (home premium still wins -- see the function).
  if ! "$ONCE" && dispatch_claim_tick; then end_of_tick_pause; continue; fi   # FF-12: the next dispatch entry is worked in its own project first
  if ! "$ONCE" && borrow_premium_from_projects; then end_of_tick_pause; continue; fi
  if ! "$ONCE"; then pinned_project_draft; fi   # a pinned task in another registered project is drafted there; falls through to this lane's own seed and claim

  # Seed pending/ with a new task if the queue has room to generate one -- local-worker.ps1
  # calls this every tick (task-sources.js's own CLI header: "Safe to call on every worker
  # tick"). Previously never called anywhere in this bash port, so pending/ could never
  # receive work regardless of how correct the claim logic below was.
  # >>"$LOG_FILE" (not >/dev/null): this call does real side-effecting work on every tick
  # -- generating a new pending/ task AND deep_dive's lazy lead-onboarding (git clone +
  # graph_build.py against a newly-Strong project_search lead, see task-sources.js's
  # onboardLead()) -- and both can fail in ways worth seeing. Confirmed live 2026-08-14: an
  # onboarding clone failed (project_search wrote a lead with url "N/A", not a real repo)
  # and the real `deep_dive: failed to onboard "...": ...` error task-sources.js logs via
  # console.error was silently discarded here, with no trace anywhere that onboarding had
  # ever been attempted or why Scouted Repos stayed empty despite tasks completing.
  # Every lane runs generation, unfiltered: getNextTask() walks the ONE priority ladder and returns the
  # best eligible task; the in-flight throttle is bounded by the number of live lanes (generation-throttle.js).
  # A premium-only borrowed tick seeds only when this project's adhoc/ or derived/ holds premium work (task-selection.js then generates it
  # first), so borrowing a premium tick never generates regular work in another project.
  if [[ "${LOCAL_WORKER_PIN_ONLY:-}" != 1 ]] && { ! "$PREMIUM_ONLY" || node "${PACKAGE_SRC_DIR}/pool-projects.js" --has-premium "$PIPELINE_DIR" worker-seed 2>>"$LOG_FILE"; }; then   # a pin-only tick generates nothing (a run takes 37+ s of the 60 s start limit)
    # Several lanes tick on one project and each one walked the whole generation ladder (a node start with its module load, about 0.14 CPU-s, plus three git probes of the
    # candidate docs) a few seconds after the last: 13 runs in 75 s for ONE idle lane, ~100 child processes a minute (CPU analysis 2026-11-07). A run that another lane (or this one)
    # finished for the same pipeline within AGENT_MANAGER_TASK_SOURCES_DEDUPE_SECS (default 60, 0 = off) has nothing new to find, so this tick skips it. The stamp is a file holding the
    # epoch of the last run, read with builtins only (no fork); a missing or unreadable stamp runs it, so the worst case is today's behaviour.
    # 2026-12-07 (IO measurement on wok's HDD): one run now takes 37+ s (8,900 read syscalls/s, 58 MB/s rchar), so with a 5 s window measured from the START another lane began an
    # overlapping copy for the same pipeline 5 s later and a run was in progress almost all the time. Now: (1) a non-blocking flock on <stamp>.lock lets only one run per pipeline
    # happen at once -- a lane that finds it held skips this tick, no waiting; (2) the stamp is written again when the run ENDS, so the window counts from the end (the pre-run write
    # stays so a killed run still holds the window, and so a lane checking during the run skips without trying the lock); (3) the default is 60 s: a run queues at most one task, and
    # the measured arrival into pending/ was about 9 an hour for agent-manager, far under the ~37 an hour one run per (37 + 60) s allows, so a minute's delay is harmless.
    ts_window="${AGENT_MANAGER_TASK_SOURCES_DEDUPE_SECS:-60}"
    ts_stamp="${AGENT_MANAGER_STATE_DIR:-$HOME/.local/state/agent-manager}/task-sources-stamps/${PIPELINE_DIR//\//_}"
    ts_now=0 ts_last=0
    printf -v ts_now '%(%s)T' -1
    [[ "$ts_window" =~ ^[0-9]+$ ]] || ts_window=60
    if (( ts_window > 0 )) && [[ -r "$ts_stamp" ]]; then read -r ts_last < "$ts_stamp" 2>/dev/null || ts_last=0; fi
    [[ "$ts_last" =~ ^[0-9]+$ ]] || ts_last=0
    if (( ts_window == 0 || ts_now - ts_last >= ts_window )); then
      ts_fd=''
      # Lock fd opened with a builtin; if the lock file cannot be opened the run goes ahead unlocked (worst case = the old behaviour, never a stuck seed).
      # A window of 0 turns the whole guard off (no stamp, no lock), as before.
      if (( ts_window > 0 )) && mkdir -p "${ts_stamp%/*}" 2>/dev/null && { exec {ts_fd}>>"${ts_stamp}.lock"; } 2>/dev/null; then
        if ! flock -n "$ts_fd" 2>/dev/null; then exec {ts_fd}>&-; ts_fd='-'; fi
      else
        ts_fd=''
      fi
      if [[ "$ts_fd" != '-' ]]; then
        if (( ts_window > 0 )); then printf '%s\n' "$ts_now" > "$ts_stamp" 2>/dev/null; fi
        # The lock fd is closed for node ({fd}>&-) so a child it leaves behind (a clone, a graph build) can never keep the lock held.
        if [[ -n "$ts_fd" ]]; then
          node "${PACKAGE_SRC_DIR}/task-sources.js" >>"$LOG_FILE" 2>&1 {ts_fd}>&- || true
        else
          node "${PACKAGE_SRC_DIR}/task-sources.js" >>"$LOG_FILE" 2>&1 || true
        fi
        if (( ts_window > 0 )); then printf -v ts_now '%(%s)T' -1; printf '%s\n' "$ts_now" > "$ts_stamp" 2>/dev/null; fi
        if [[ -n "$ts_fd" ]]; then exec {ts_fd}>&-; fi
      fi
    fi
  fi

  # Resume any task already sitting in THIS instance's own drafting/ folder before claiming
  # anything new -- a claim only ever gets processed by whichever worker process happened
  # to be running at that moment; if that process was killed or crashed mid-draft-call
  # (confirmed live 2026-08-14: repeated worker restarts during that day's development left
  # 16+ tasks claimed but never drafted), nothing previously re-attempted them, since the
  # claim loop below only ever looks at pending/ for NEW work. Matches local-worker.ps1's
  # own "orphaned claim: recovered automatically at the next worker startup" behavior,
  # except run every tick (not just at startup) so it also self-heals from an interrupted
  # draft call without a full process restart being needed.
  #
  # Oldest-mtime-first (2026-09-07, Grimmethy: "the decompose job... dig in and fix the
  # systemic issue" -- root-caused live): this loop used to list the directory with a
  # plain `ls -1` (alphabetical) and `break` out of the WHOLE resume pass the moment any
  # ONE item hit an infra-shaped failure (the very next lines below) -- fine for pacing
  # within a single tick, but alphabetical order is a stable ranking that has nothing to
  # do with arrival time. Confirmed live: worker-reasoning-p40's own drafting/ folder had
  # 7 genuinely stuck leftover items spanning 08:50-13:52 -- the OLDEST (08:50) had a
  # single failed attempt and hadn't been touched since, while the NEWEST arrival (13:52,
  # whose name happened to sort alphabetically first) was the one getting retried every
  # single tick. Any freshly-claimed leftover with an alphabetically-earlier name
  # permanently cuts the line ahead of a much older item still waiting its bounded-retry
  # turn -- a real starvation bug, not just an ordering nicety: the older item's
  # DRAFT_FAILURE_RETRY_LIMIT/DRAFT_INFRA_REQUEUE_LIMIT bookkeeping can never advance
  # (and therefore can never resolve to blocked/requeued/succeeded and free itself) if it
  # never gets a turn at all. `ls -1tr` (mtime, reversed -> oldest first) matches this
  # pipeline's own existing "oldest-first" fairness convention (pending/'s own mtime-sort
  # claim ranking, next-claimable-task.js) instead of an accidental alphabetical ordering.
  drafting_instance_dir="${QUEUE_DIR}/drafting/${INSTANCE_ID}"
  if [[ -d "$drafting_instance_dir" ]]; then
    while IFS= read -r name; do
      [[ "$name" == *.json ]]                                                  || continue
      wpath="${drafting_instance_dir}/${name}"
      [[ -f "$wpath" && -s "$wpath" ]]                                        || continue
      if "$PREMIUM_ONLY" && ! is_premium_file "$wpath"; then continue; fi       # a premium-only borrowed tick leaves regular leftovers for later
      # Rate-limit deferral (src/draft-quota.js): leave the item alone until its stated reset has passed. No failure was counted.
      if node "${PACKAGE_SRC_DIR}/draft-quota.js" deferred "$wpath" 2>/dev/null; then continue; fi
      printf '[worker-%s] resuming leftover drafting item: %s\n' "$INSTANCE_ID" "$name"
      # A resumed item that predates the claimedAt stamp (or a chat-preempt requeue that
      # skipped drafting/) gets one now, set-once -- see the claim site's comment.
      node -e 'try{const fs=require("fs"),p=process.argv[1],o=JSON.parse(fs.readFileSync(p,"utf8"));if(!o.claimedAt){o.claimedAt=new Date().toISOString();fs.writeFileSync(p,JSON.stringify(o,null,2));}}catch(e){}' "$wpath" 2>/dev/null || true
      process_drafting_file "$wpath"
      did_work=true
      # A borrowed (--once) tick is ONE item, not a batch: return to the daemon so the lane re-checks its HOME project before taking anything
      # else, then borrows again straight away if home is still empty (the daemon loop sleeps 1s after a tick that did work). 2026-09-20: a
      # borrowed tick used to drain the borrowed project's whole pending/ list, keeping both lanes off PF's newly eligible work for 14-25 min.
      if "$ONCE"; then break; fi
      # Intra-tick backoff gap fix (2026-08-25, proven live: an infra-shaped failure here
      # left this same loop free to immediately resume the NEXT leftover item with zero
      # delay -- the exponential backoff at the bottom of the outer `while :; do` loop only
      # ever runs once, after this whole tick's work is done, so it can't pace anything
      # WITHIN a tick. Stop claiming more work this tick the moment an infra failure is
      # seen, so the tick actually ends and the backoff sleep below gets a chance to run
      # before this worker touches Ollama again.
      if "$TICK_HAD_INFRA_FAILURE"; then
        printf '[worker-%s] infra-shaped failure -- stopping this tick early instead of resuming more leftover items\n' "$INSTANCE_ID" >&2
        break
      fi
    done < <(ls -1tr "$drafting_instance_dir" 2>/dev/null)
  fi

  # Read pending/ directory listing for work items to claim, PRIORITY-SORTED (fix,
  # 2026-08-22, Grimmethy: "I have it set to priority 65 [staleness_audit]... Staleness
  # audit should be running right now"): task-sources.js's `priority` value (whatever
  # registerTaskSource() was called with, including any AGENT_MANAGER_TASK_PRIORITIES
  # override) had ALWAYS only governed which next*Task() generator runs first when
  # producing a NEW pending/ task -- it had zero effect on the order this claim loop
  # consumes files ALREADY sitting in pending/, which used to be a plain `ls -1`
  # (alphabetical) listing. Normally invisible (pending/ usually holds ~1 item at a time,
  # generated one per tick), but confirmed live the moment pending/ actually held a real
  # backlog (22 tasks, from a bulk requeue): a priority-64 staleness_audit task sat dead
  # last behind priority-81 performance_review tasks purely because
  # "staleness-audit-..." alphabetically sorts after "performance-...". Sorted here by
  # each file's OWN task's resolved source priority (ascending -- lower number = higher
  # priority, same convention task-sources.js's own getRegisteredSources() sort already
  # uses), falling back to mtime (oldest first) to keep FIFO fairness within one priority
  # tier, and Infinity for any file whose task/source can't be resolved (parse failure,
  # unregistered source) -- unsortable is worst-case priority, not silently dropped.
  # This ranking (plus the per-item reasoningTierFor() lane filter that used to live
  # further down this loop) now lives in src/next-claimable-task.js -- a real tested
  # module instead of an inline `node -e` block, extracted 2026-09-06 so it could also
  # carry the operator "assign this task to this worker" pinnedWorker override (see that
  # file's own header comment) without a second untested inline script growing alongside it.
  items=()                                                                      # no `local` here because we're at script scope (not function), so declare without keyword — PowerShell would use just `$items = @()` directly with no type keyword either.
  pdir="$QUEUE_DIR/pending"                                                    # compute pending dir once — matches task-sources.js's own writeTask() destination (queue/pending), not the old bare "pending/" this script used to read from (which task-sources.js never wrote to, so this claim loop always found nothing).

  # 2026-09-18 (pipeline throughput investigation, following the qwen2.5:3b GPU-thrashing
  # fix): the resume-leftover loop above already stops touching Ollama the moment ONE
  # leftover item hits an infra-shaped failure -- correct pacing during a genuine outage,
  # but it never stopped THIS block from claiming a brand-new task the SAME tick. Under
  # sustained (not outage-level) GPU contention -- now a structural fact once two lanes
  # share one physical GPU on the same model -- nearly every tick's resume attempt fails
  # and breaks early, so at most one stuck leftover gets a retry attempt per tick while
  # new claims kept flowing in unthrottled: the orphaned-retry backlog grows faster than
  # it can ever drain. Confirmed live: queue/drafting/worker-1/ held 17 items, one over
  # 10 hours old with only 3 recorded attempts (retries landing hours apart, not ticks
  # apart), while zero tasks reached queue/done/ in 30+ minutes despite individual model
  # calls completing successfully. Skipping a new claim too, on the SAME tick an infra
  # failure was already seen, means this tick backs off from Ollama entirely rather than
  # only half-backing-off -- the backlog can no longer outgrow its own drain rate.
  if [[ -r "$pdir" ]] && ! "$TICK_HAD_INFRA_FAILURE" && ! { "$ONCE" && "$did_work"; }; then   # a borrowed tick that already resumed its one leftover item claims nothing more. check readability before attempting readdir (same safety pattern as PowerShell's Test-Path before foreach — user might have permissions-restricted dir that should be skipped not crash-the-loop).
    # ONE read of the pending queue per tick: the ranking call also says which tasks are premium (name<TAB>1 or 0), so a premium-only tick no longer
    # re-reads and re-parses every ranked file to pick them out.
    while IFS=$'\t' read -r name premium_flag; do
      [[ -n "$name" ]] || continue
      if "$PREMIUM_ONLY" && [[ "$premium_flag" != 1 ]]; then continue; fi
      items+=("$name")
    done < <(node "${PACKAGE_SRC_DIR}/next-claimable-task.js" "$pdir" "$INSTANCE_ID" --with-premium 2>/dev/null)

    # Pin gate: a cloud lane with an active pin may only claim the pinned task. Read the pin file directly (waitingOrWorkingPin returns null for finished pins, so it cannot be used here).
    PIN_FILE="${AGENT_MANAGER_PINNED_LANES_DIR:-${HOME}/.local/state/agent-manager/pinned-lanes}/${INSTANCE_ID}.json"
    PINNED_TASK_ID=""
    if [[ -f "$PIN_FILE" ]]; then
      PINNED_TASK_ID=$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(o.taskId||"")}catch(e){}' "$PIN_FILE" 2>/dev/null) || PINNED_TASK_ID=""
    fi

    # Critical before pin (a borrowed critical tick only): the critical list is read ONCE per tick. An unreadable list leaves CRITICAL_LIST_OK=0, so the pin gate
    # keeps today's rule and logs one line here. critical_before_pin (used by the pin gate below) lets a task on that list through and nothing else.
    CRITICAL_LIST_OK=0
    if [[ "${CRITICAL_BORROW_TICKS:-0}" -gt 0 && -n "$PINNED_TASK_ID" ]]; then
      if [[ "$(node -e 'try{const cs=require(process.argv[1]);const r=cs.readCriticalState(process.argv[2]);console.log(r.unreadable?"unreadable":"ok")}catch(e){console.log("unreadable")}' "${PACKAGE_SRC_DIR}/critical-state.js" "$PIPELINE_DIR" 2>/dev/null)" == ok ]]; then
        CRITICAL_LIST_OK=1
      else
        printf '[worker-%s] critical list unreadable -- pin gate uses today'"'"'s rule this tick\n' "$INSTANCE_ID" >&2
      fi
    fi
    critical_before_pin() {
      # $1 = task file, $2 = task id. Returns 0 only for a task on the critical list in a borrowed critical tick whose list was readable.
      [[ "${CRITICAL_BORROW_TICKS:-0}" -gt 0 && "${CRITICAL_LIST_OK:-0}" == 1 ]] || return 1
      node "${PACKAGE_SRC_DIR}/pin-critical.js" "$PIPELINE_DIR" "$1" 2>>"$LOG_FILE" || return 1   # src/pin-critical.js: the record must be on the critical list
      local verdict
      verdict="$(node -e 'try{const cs=require(process.argv[1]);const t=JSON.parse(require("fs").readFileSync(process.argv[2],"utf8"));const r=cs.readCriticalState(process.argv[3]);console.log(!r.unreadable&&cs.isCritical(t,r.items,{pipelineDir:process.argv[3]})?"yes":"no")}catch(e){console.log("no")}' "${PACKAGE_SRC_DIR}/critical-state.js" "$1" "$PIPELINE_DIR" 2>/dev/null)"
      [[ "$verdict" == yes ]] || return 1
      printf '[worker-%s] critical task %s goes before the pin %s\n' "$INSTANCE_ID" "$2" "$PINNED_TASK_ID" >&2
      return 0
    }

    # FF-12: a dispatch tick (dispatch_claim_tick, run by the daemon) runs this --once tick in the entry's own project with
    # AGENT_MANAGER_DISPATCH_TASK_ID set: only that task may be claimed here, nothing else. When it is not among the claimable
    # items the tick claims nothing and the daemon releases the entry. Every other tick (home, pool borrow, premium reach)
    # claims in today's order: the dispatch queue is read once per lane tick, by the daemon, never again in here.
    if [[ -n "${AGENT_MANAGER_DISPATCH_TASK_ID:-}" ]]; then
      dispatch_only=()
      for name in ${items[@]+"${items[@]}"}; do                               # the file name is <id>.json for every queued task: no node call needed
        if [[ "$name" == "${AGENT_MANAGER_DISPATCH_TASK_ID}.json" ]]; then dispatch_only=("$name"); break; fi
      done
      for name in ${items[@]+"${items[@]}"}; do                               # a record whose file name differs from its id (rare): read the id
        (( ${#dispatch_only[@]} == 0 )) || break
        if [[ "$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).id||"")}catch(e){}' "${pdir}/$name" 2>/dev/null)" == "$AGENT_MANAGER_DISPATCH_TASK_ID" ]]; then
          dispatch_only=("$name")
          break
        fi
      done
      if (( ${#dispatch_only[@]} > 0 )); then
        printf '[worker-%s] dispatch queue: claiming %s in its own project %s\n' "$INSTANCE_ID" "$AGENT_MANAGER_DISPATCH_TASK_ID" "$PIPELINE_DIR"
      else
        printf '[worker-%s] dispatch queue: %s is not claimable in %s this tick -- claiming nothing\n' "$INSTANCE_ID" "$AGENT_MANAGER_DISPATCH_TASK_ID" "$PIPELINE_DIR"
      fi
      items=(${dispatch_only[@]+"${dispatch_only[@]}"})
    fi

    # Iterate each pending draft, process if ready:
    for name in "${items[@]}"; do                                             # loop over collected filenames one at a time — bash array iteration via `${array[@]}` syntax (each element becomes separate word when quoted). Equivalent of PowerShell's `foreach ($item in $drafts)` which we're mirroring here since both languages use the same conceptual model for "do this to every X in collection".
      wpath="${pdir:?}/$name"                                                     # full path to file being processed — ${pdir?} forces pdir to be defined (prevents silently using empty var that would otherwise expand to /filename with leading slash). We're inside process substitution so pdir is available via outer-shell variable inheritance; bash doesn't strictly enforce this for local scopes but we use ? expansion for safety since typos in $pdir could write files to unexpected locations which would be confusing debugging story.

      if [[ ! -f "$wpath" || ! -s "$wpath" ]]; then                          # skip non-files / empty draft file (likely crashed during partial-write by some other loop; we don't want to process half-written state). PowerShell uses `-File` test operator plus `Test-Path` check for same condition — bash's [[ -f && -s ]] is equivalent shorter form.
        printf '[worker-%s] skipping non-file or empty: %s\n' "$INSTANCE_ID" "$name" >&2    # informational message on stderr since this isn't an actual failure (just a skipped item), but we want operator to see why certain files weren't processed without them thinking something's broken.
        continue;                                                               # next item in for loop; bash continues by default after any test block unless we break/return to exit the whole function — but 'continue' is the right one here since we want this worker-loop overall to keep running, just skip this iteration's work (same semantics of PowerShell's `continue` statement within its foreach which does identical skipping behavior at inner loop level).
      fi

      # Try to parse as JSON using node (we use Node CLI rather than jq because agent-manager's other CLIs run in Node already; keeping same runtime avoids adding system deps).
      task_id=""                                                                 # initialize each fetch attempt fresh — bash doesn't auto-reset variables inside loops so we must explicitly clear each iteration. Same pattern PowerShell uses: $id = ""; try { ... } catch {}; `if ($null -ne $id) {...}` would also work but this more direct form is what we pick here since both equivalent anyway.
      claim_succeeded=false                                                      # default to false until task_id successfully extracted — same design philosophy as PowerShell's `$success = ... ; if($success){...}; continue` flow where initial state starts in "didn't process anything yet" until proven otherwise.
      parsed_payload="$(cat "$wpath" 2>/dev/null)"                             # read file content into shell variable; bash $( command ) captures stdout of subcommand to assign to a var (we use it for small files < few KB which our drafts never exceed). 2>/dev/null redirects any read-error messages OUT of the captured output so operator doesn't see them in normal status log when some draft might be mid-write by another loop at same time.

      if [[ -n "${parsed_payload:-}" ]]; then                                   # check file had content (we don't want to process 0-byte drafts since they'd just run ornith-client on nothing — same safety check as PowerShell's `$content = $file.OpenText().ReadToEnd(); if ($content.Length -gt 0)` block inside foreach. Without this, one empty draft could cause `node: command not found` or similar cascading error message downstream that looks like an orchestrator bug but isn't.
        task_id="$(echo "$parsed_payload" | node -e 'try{var j=JSON.parse(require("fs").readFileSync("/dev/stdin","utf8")); console.log(j.taskId||j.draftId||j.id)}catch(e){}' 2>/dev/null)"    # extract taskId (or fallback draftId, or fallback id -- task-sources.js's writeTask() writes the task's identifier under "id", never "taskId"/"draftId", so those two alone always came back empty) from parsed JSON with node CLI; bash captures stdout back into task_id (was overwriting parsed_payload instead, leaving task_id permanently "" so the -n check below could never pass regardless of what the JSON contained). JSON.parse's second arg was a reviver `(x)=>{throw x}` that unconditionally re-throws every value it's given, so parsing failed for every file regardless of content -- dropped it; JSON.parse needs no reviver here, we just want the plain parsed object. Same semantics as PowerShell's `var id = JSON.parse($json).taskId` except that one-line Node invocation gets redirected into a script context where the parsing logic has no top-level await so we wrap it in try-catch to swallow parse errors (which would otherwise crash this bash worker loop since the exit code non-zero terminates outer while).
        if [[ -n "$task_id" ]]; then                                            # guard: only mark success if some task id came back — same pattern as PowerShell's `$id = $result | ConvertTo-Json -Depth 3 | ... ; if ($null -ne $Id){...}; }'` conditional check that follows the data flow from parsing through to use.
          claim_succeeded=true                                                   # set to true only after successful extraction — mirrors what `try { $ok = true; ... } catch {}; if($ok)...` would do in PowerShell for same intent. We use explicit boolean assignment via string-true/strings-false rather than relying on exit codes being reliable because node's output can silently fail without non-zero exit code (e.g. malformed JSON that returns undefined taskId).
        fi
      fi

      # Pin gate: if this lane has an active pin, only the pinned task may be claimed. The pin file is read once before the loop; if settle just cleared it, PINNED_TASK_ID is empty and the gate is a no-op.
      if [[ -n "$PINNED_TASK_ID" && "$task_id" != "$PINNED_TASK_ID" ]] && ! critical_before_pin "$wpath" "$task_id"; then
        printf '[worker-%s] pin gate: skipping %s (pinned to %s)\\n' "$INSTANCE_ID" "$task_id" "$PINNED_TASK_ID" >&2
        continue
      fi

      # (Lane/tier filtering no longer exists: src/next-claimable-task.js returns every task this
      # instance may claim, in priority order; only the pinnedWorker operator override narrows it.)

      if "$claim_succeeded"; then
        # Loop detector (HUB1120 4/4): skip an item whose record is unchanged since its last recorded result. Exit 3 = skip; any other exit (0 = proceed, 2 = usage/read error) proceeds as normal.
        ld_rc=0
        node "${PACKAGE_SRC_DIR}/loop-detector.js" "$task_id" "draft" 2>>"$LOG_FILE" || ld_rc=$?
        if [[ "$ld_rc" -eq 3 ]]; then
          printf '[worker-%s] loop-detector: %s unchanged since its last result -- skipping claim\n' "$INSTANCE_ID" "$task_id" >&2
          claim_succeeded=false
        fi
      fi
      if "$claim_succeeded"; then
        # Claim-repeat guard (src/claim-repeat-guard.js): the same task claimed again and again with no result is a loop. At the limit the record is moved to blocked (a recorded failure for the overseer) and this claim is skipped. Exit 3 = skip; any other exit proceeds.
        cr_rc=0
        node "${PACKAGE_SRC_DIR}/claim-repeat-guard.js" "$task_id" 2>>"$LOG_FILE" || cr_rc=$?
        if [[ "$cr_rc" -eq 3 ]]; then
          printf '[worker-%s] claim-repeat-guard: %s claimed too often with no result -- blocked, skipping claim\n' "$INSTANCE_ID" "$task_id" >&2
          claim_succeeded=false
        fi
      fi
      if "$claim_succeeded"; then                                               # actual claim action: rename pending/$name -> drafting/${INSTANCE_ID}/$name (use mv because we don't want to COPY — mv is atomic on same filesystem which prevents race where another loop picks up the same draft after we 'claimed' it). Bash's `mv` works for this; equivalent of PowerShell's `Move-Item -Force` which would do identical work under its file-system abstraction but bash doesn't need `-Force`.
        mkdir -p "${QUEUE_DIR}/drafting/${INSTANCE_ID}" >/dev/null 2>&1 # ensure destination exists before moving into it — bash's mv doesn't auto-create parent dirs; if we didn't mkdir we'd get 'No such file or directory' error on first claim attempt which would look like daemon failed but actually just meant the folder wasn't created yet (same issue PowerShell hits too and they handle with pre-creation pattern via -Force flag on New-Item).

        orig_name="$name"                                                         # captures current value of $name variable which bash would overwrite on next loop iteration's assignment, same trick PowerShell uses when it stores off the original path in a separate variable before mutating the input.
        new_wpath="${QUEUE_DIR}/drafting/${INSTANCE_ID}/${orig_name}"     # destination file path (same name but moved to drafting/ folder under this instance, matching task-sources.js's own "queue/drafting/<InstanceId>/<id>.json" convention -- was previously "$AGENT_MANAGER_REPO_ROOT/drafting/..." with no queue/ prefix at all, a path nothing else in the system reads from).

        # 2026-09-12 (screaminggoatclubmt, real live race: worker-p40 and worker-1 both
        # logged "claiming pipeline-debrief-...json" for the SAME pending file within the
        # same tick, then worker-1's own draft call failed with ENOENT for its drafting/
        # copy): the no-clobber flag of mv only guards the DESTINATION path -- useless as
        # cross-lane protection here, since every instance claims into its own distinct
        # drafting/<INSTANCE_ID>/ subdir, so two lanes racing for the same pending item
        # never collide on the same target and -n has nothing to refuse. What DOES make
        # this race-safe is mv's atomicity on the SOURCE: at most one lane's mv can ever
        # actually find $wpath still there when it runs, and that one wins outright; every
        # OTHER lane's mv fails with a real nonzero exit (source already gone) -- but this
        # script used to never check that exit code, so the loser printed "claimed" and
        # wrote a "working" heartbeat anyway, then process_drafting_file failed on a file
        # that was never actually written to $new_wpath. The mv itself was already
        # correct; only the missing check was the bug. Now: attempt the move FIRST, before
        # announcing anything or touching heartbeat state, and skip this item cleanly (not
        # an infra-shaped failure, not a real error -- just a race this lane legitimately
        # lost) if it didn't land.
        # Hard-link claim: ln fails if new_wpath already exists (another lane won), so nothing is ever overwritten or moved aside.
        if ! ln -- "$wpath" "$new_wpath" 2>/dev/null || ! rm -f -- "$wpath" || [[ ! -f "$new_wpath" ]]; then
          printf '[worker-%s] lost claim race for %s (another lane claimed it first this tick) -- skipping\n' "$INSTANCE_ID" "$name" >&2
          continue
        fi

        # Premium-only re-check (2026-10-20, HUB0813 1/3): the top-of-tick gate at line 674
        # only runs once per tick, before the claim loop. A --once borrowed child can be
        # borrowed across ticks, and the operator may flip the switch between the home tick's
        # gate check and this child's claim step (the child is a separate bash process, not
        # held by the home daemon). Without a second check, a switched-off worker could still
        # claim a premium task via a borrowed tick -- bypassing the operator's kill switch.
        # Re-check immediately before the claim: if the switch is now on, behave exactly like
        # the top-of-tick gate did (increment SWITCHED_OFF_TICKS, print transition message on
        # first tick, write disabled heartbeat, exit 0 for --once) so the borrowed child
        # claims nothing and the operator sees consistent state.
        if "$PREMIUM_ONLY" && worker_switched_off "$INSTANCE_ID"; then
          if (( SWITCHED_OFF_TICKS == 0 )); then
            printf '[worker-%s] %s\\n' "$INSTANCE_ID" "$(worker_switch_message "$INSTANCE_ID")" >&2
          fi
          SWITCHED_OFF_TICKS=$((SWITCHED_OFF_TICKS + 1))
          write_heartbeat_file "$INSTANCE_ID" "disabled" "$HEARTBEAT_MODEL" "" "" "$STARTED_AT"
          if "$ONCE"; then exit 0; fi
          continue
        fi

        printf '[worker-%s] claiming %s\n' "$INSTANCE_ID" "$name"               # log that we're about to attempt claim — same kind of status emit as PowerShell's `$null = Write-Host "Processing $draftName"` block which prints progress to operator console so they know daemon IS doing something (otherwise they'd wonder if it hung silently).
        write_heartbeat_file "$INSTANCE_ID" "working" "$HEARTBEAT_MODEL" "$task_id" "draft" "$STARTED_AT"
        # Stamp claimedAt (ISO) so the dashboard's chat-preempt age gate knows when THIS
        # lane actually started working the task (heartbeat startedAt is daemon uptime;
        # .model-locks startedAt is per model sub-call). Set-once: a resume keeps the
        # original. Also clears pinnedWorker (2026-09-06): a one-shot operator assignment
        # shouldn't keep re-attracting the same task to the same lane on some later
        # ordinary requeue -- the 'operator-assigned' history event already on this task
        # (stamped by POST /api/instances/<id>/assign-task) is the permanent record of the
        # pin, not this live field. Best-effort, never blocks the claim.
        node -e 'try{const fs=require("fs"),p=process.argv[1],o=JSON.parse(fs.readFileSync(p,"utf8"));let dirty=false;if(!o.claimedAt){o.claimedAt=new Date().toISOString();dirty=true;}if(o.pinnedWorker){delete o.pinnedWorker;dirty=true;}if(dirty)fs.writeFileSync(p,JSON.stringify(o,null,2));}catch(e){}' "$new_wpath" 2>/dev/null || true
        printf '[worker-%s] claimed %s -> %s\n' "$INSTANCE_ID" "$wpath" "$new_wpath"     # log claim action with old+new paths — same information PowerShell's `$null = Write-Host "Claimed $src for $dest"` writes but using file redirection operator to send our printf output directly into stderr (which gets captured by launch.sh later via `nohup ... > /dev/null 2>&1 &` and tee'd into HOME_LOGS directory so user can review claim history later in log files even if their terminal is closed or busy).

        # Run the actual plan -> implement -> critique -> (revision) passes against Ornith,
        # via local-draft.js (a port of local-worker.ps1's equivalent sequence -- see that
        # file's header comment for scope: the 6 domains task-domains.json actually wires up
        # on Linux, not arch_discovery/arch_import's extra structural-check pass). Mutates
        # new_wpath's task JSON in place with pass results and status:"needs-review" on
        # success; leaves task JSON untouched on a thrown error so it isn't corrupted. If
        # THIS process gets killed/restarted before process_drafting_file returns, the
        # leftover-drafting resume pass at the top of the next tick (any instance's next
        # tick, not just this one's) picks the file back up automatically.
        process_drafting_file "$new_wpath"
        did_work=true
        if "$ONCE"; then break; fi                                                 # borrowed tick = ONE item (see the leftover loop above)
        # Intra-tick backoff gap fix (2026-08-25, proven live: worker-1 claimed a fresh
        # pending item 0.63s after an infra-shaped draft-call failure on the PREVIOUS item,
        # same tick -- the exponential backoff at the bottom of the outer loop only runs
        # once per tick, after this whole `for name in items` loop already finished, so it
        # never had a chance to pace anything WITHIN a tick that claims several items back
        # to back). Stop claiming more items this tick the moment an infra failure is seen;
        # whatever's left in `items` stays in pending/ untouched and is simply picked up
        # again -- via the same priority/mtime sort -- once this worker's next tick starts,
        # by which point the backoff sleep below has actually run.
        if "$TICK_HAD_INFRA_FAILURE"; then
          printf '[worker-%s] infra-shaped failure -- stopping this tick early instead of claiming more pending items\n' "$INSTANCE_ID" >&2
          break
        fi
        # Re-rank after every processed item (2026-10-15, premium head-of-line starvation): `items` above is a snapshot taken ONCE at the top of the
        # tick, and generation (task-sources.js) + ranking (next-claimable-task.js) only run at the top of a tick, so draining the whole snapshot
        # meant a premium task generated or released meanwhile waited for every remaining item (worker-3090: 59 claims in one tick, ~6h; HUB0148-02..07
        # and 17 other premium tasks sat unclaimed). End the tick here instead: did_work is already true, so the end-of-tick pause is the 1s
        # busy-loop guard, not the idle poll, and the next tick regenerates and re-ranks before the next claim. Skips (`continue` above) did no work
        # and correctly do not end the tick.
        break
      fi

    done                                                                         # end per-filename loop within current tick — bash doesn't auto-close the `for name in "${items[@]}"` scope; 'done' keyword terminates it same way PowerShell closes each block with } or closing brace pattern (we use bash's explicit 'done' syntax which is required).
  fi                                                                            # close if -r "$pdir" conditional check block — same structure as PowerShell's `if (( Test-Path $pending )) { ... }` where body only runs test succeeds; we mirror that with [[ ]] && {} pattern using braces around body.

  # A borrowed tick ends here: report what it did to the daemon that ran it (no sleep, no backoff, never borrows further).
  if "$ONCE"; then
    if "$TICK_HAD_INFRA_FAILURE"; then exit 11; fi
    if "$did_work"; then exit 10; fi
    exit 0
  fi
  # Nothing to do in the home project this tick -> work another suite project NOW rather than idle (docs/design-notes/idle-pool-borrowing.md).
  if ! "$did_work" && ! "$TICK_HAD_INFRA_FAILURE"; then borrow_from_pool; fi

  end_of_tick_pause
done                                                                             # end top-level 'while' loop here — bash `do...done` syntax pair; mirror of PowerShell's `while (...){ ... }` curly-brace structure we're replacing (bash has no native boolean true so ':' used as the always-true condition).
