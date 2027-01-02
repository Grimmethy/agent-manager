#!/usr/bin/env bash
# Review-daemon: scans queue/review/*.json (tasks local-worker.sh's draft pass has finished, status "needs-review"), invokes review-task.js's Ornith majority-vote gate to approve or block each one. Port of src/review-runner.ps1's 'ornith' review-provider path.

set -u                                                                              # strict mode: catch unset var typos before they surface as confusing errors deep inside daemon logic (PowerShell doesn't have equivalent by default but this is bash best practice).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"                 # locate scripts/ dir so we can reference sibling files regardless of where script was invoked from.

source "${SCRIPT_DIR}/orc-common.sh"                                                  # load shared env loader and config — required first step before any daemon logic since everything depends on AGENT_MANAGER_REPO_ROOT being set correctly (which the .env file provides).
readonly INSTANCE_ID="${1:-review-0}"                                              # default instance id for this review-daemon; same convention as PowerShell's `$env:InstanceID -or 'default'` pattern so logs can be grouped per-review-job.
export AGENT_MANAGER_INSTANCE_ID="$INSTANCE_ID"                                     # so local-client.js (invoked as a node child of this process) can stamp its in-flight lock records with who's holding them -- see model-inflight-lock.js; purely diagnostic, not required for the lock's own correctness.
# --once (docs/design-notes/idle-pool-borrowing.md): ONE tick, exit 10 (reviewed something) / 0 (nothing) -- how an idle reviewer BORROWS a tick from another suite
# project, run as a child of the reviewer daemon under that project's env (same contract as local-worker.sh --once).
ONCE=false
[[ "${2:-}" == "--once" ]] && ONCE=true
if ! "$ONCE"; then export AGENT_MANAGER_DAEMON_PID="$$"; fi
# Premium-only borrowed review tick (2026-10-18, premium reach -- src/pool-projects.js header): the daemon runs a --once child with
# AGENT_MANAGER_PREMIUM_ONLY_TICK=true when ANOTHER registered project holds a premium review and the home review/ holds none. Such a child
# reviews premium items only, so it never takes that project's regular reviews. Ignored without --once.
PREMIUM_ONLY=false
if "$ONCE" && [[ "${AGENT_MANAGER_PREMIUM_ONLY_TICK:-}" == "true" ]]; then PREMIUM_ONLY=true; fi
# Reads file names (one per line) on stdin and prints, in the same order, those in dir $1 whose task has a top-level premiumPriority === true
# (the same helper as local-worker.sh's; one node process for the whole listing).
filter_premium_names() {
  node -e 'const fs=require("fs"),path=require("path"),d=process.argv[1];for(const n of fs.readFileSync(0,"utf8").split("\n")){if(!n)continue;try{if(JSON.parse(fs.readFileSync(path.join(d,n),"utf8")).premiumPriority===true)console.log(n)}catch(e){}}' "$1" 2>/dev/null
}
# Automatic change-review items go AFTER everything else (2026-12-02): a change_review item reviews a commit that is already merged, while every other item in review/ (a build
# piece, a hub piece, a hand carry) is work that still waits to merge. Reads file names (one per line) on stdin and prints them in the same order, except that names starting
# with change-review- (but not the change-review-fix- repair tasks, which are build work) are printed last, also in their original order.
order_blocking_first() {
  local line
  local -a late=()
  while IFS= read -r line; do
    if [[ "$line" == change-review-* && "$line" != change-review-fix-* ]]; then late+=("$line"); else printf '%s\n' "$line"; fi
  done
  if (( ${#late[@]} > 0 )); then printf '%s\n' "${late[@]}"; fi
  return 0
}
filter_node_draft_names() {
  node -e 'const fs=require("fs"),path=require("path"),d=process.argv[1];for(const n of fs.readFileSync(0,"utf8").split("\n")){if(!n)continue;try{const t=JSON.parse(fs.readFileSync(path.join(d,n),"utf8"));if(typeof t.fromNode==="string"&&t.fromNode)console.log(n)}catch(e){}}' "$1" 2>/dev/null
}

# Refuse to start if a live process already holds this instanceId -- see local-worker.sh's
# identical call and agent-manager-common.sh's check_instance_liveness for the full rationale.
"$ONCE" || check_instance_liveness "$INSTANCE_ID" || exit 1

# Claim-the-heartbeat-immediately fix (2026-08-25) -- same race, same fix, as
# local-worker.sh's identical write_heartbeat_file call added right after its own
# check_instance_liveness (see that file's own comment for the full incident: a
# stale pre-restart heartbeat left uncorrected long enough for queue-watchdog's
# dead-process-check to spawn a duplicate instance believing this one was dead).
# This script's own gap before its first heartbeat write (previously at the top of the
# main loop) is smaller than local-worker.sh's, but not zero -- write it here too rather
# than rely on that margin staying small.
"$ONCE" || write_heartbeat_file "$INSTANCE_ID" "starting" "${LOCAL_MODEL:-}" "" "" "$(date -u '+%FT%T.%NZ' 2>/dev/null)"

STOP_REQUESTED=0   # set by the TERM/INT trap below; read at the top of each tick and before each item
# Graceful stop: same reasoning as local-worker.sh's trap -- deferred until the current
# foreground review call returns, so this exits between items rather than mid-vote.
trap 'printf "[review-%s] SIGTERM/SIGINT received -- exiting after current tick.\n" "$INSTANCE_ID" >&2; STOP_REQUESTED=1' TERM INT

HOME_LOGS="${HOME_LOGS:-$LOG_DIR}"                                                  # HOME_LOGS where we drop per-instance log files (so each daemon writes to its own file in a common folder rather than clobbering one another). Same idea as PowerShell's $env:LocalStatePath/log/$env:InstanceID pattern.
LOG_FILE="${HOME_LOGS}/review-runner-${INSTANCE_ID}.log"          # per-instance log file — keeps reviewer status separate from worker (so operator can grep one without seeing other loops' output mixed in). Same pattern as PowerShell's `Start-Transcript -Path $jobLog` which each daemon script opens for its own status tracking.
source "${SCRIPT_DIR}/wake-common.sh"   # wait_for_queue_change: the idle wait (ADR-0024 S3)
source "${SCRIPT_DIR}/lib/script-reload.sh"
remember_loaded_scripts "${SCRIPT_DIR}/review-runner.sh" "${SCRIPT_DIR}/orc-common.sh" "${SCRIPT_DIR}/agent-manager-common.sh" "${SCRIPT_DIR}/wake-common.sh" "${SCRIPT_DIR}/lib/script-reload.sh"
LAST_WAKE=""; WAKE_RECONCILE_HITS=0; LAST_TICK_START=0; LAST_TICK_START_MS=0
PACKAGE_SRC_DIR="${PACKAGE_SRC_DIR:-${SCRIPT_DIR}/../src}"

mkdir -p "$HOME_LOGS" 2>/dev/null                                                      # ensure logs directory exists before writing to it; bash won't auto-create parent dirs on file write redirects (equivalent of PowerShell's `New-Item -ItemType Directory -Force $logDir` that always runs even if folder already exists — simpler one-liner than Test-Path check first).
LOG_DIR="${LOG_DIR:-$HOME_LOGS}"                                                     # LOG_DIR for script-local use; same fallback pattern as other daemons.

# Infinite polling loop same structure as all daemon scripts: bash 'while : do ... sleep' pattern matches what PowerShell does via while(true){ ... Start-Sleep -Seconds TICK } form in each .ps1 file.
STARTED_AT="$(date -u '+%FT%T.%NZ' 2>/dev/null)"
# Start-time backfill (duplicate records, HUB0001-12 class): once per real runner start, never per borrowed --once tick. scripts/reconcile-all.js
# writes only stale reason markers and never moves a record; a failure is logged and the runner still starts.
if ! "$ONCE"; then
  node "${SCRIPT_DIR}/reconcile-all.js" "$PIPELINE_DIR" >>"$LOG_FILE" 2>&1 || printf '[review-%s] duplicate backfill exited non-zero -- continuing\n' "$INSTANCE_ID" >>"$LOG_FILE"
fi

# Per-item claim (2026-10-18, a second review daemon on the P40): this loop lists queue/review/ and used to review every file it saw, which is fine for ONE
# daemon and double-reviews with two (the single-flight lock below is keyed by Ollama endpoint, so the 3090 and the P40 reviewer do not serialize against each
# other, only against their own lane's worker). A claim is an atomic `mkdir` under the instances dir; the claim is held until the NEXT item starts (or the loop/daemon ends) so it outlives the
# approve/block move that follows the review -- releasing right after the review would leave a window where the other daemon re-reviews a file that is
# about to move. A claim whose owner pid is dead, or that is older than 3 h, is stale and taken over.
CLAIM_DIR="${INSTANCES_DIR}/review-claims"
CURRENT_CLAIM=""
release_current_claim() {
  [[ -n "$CURRENT_CLAIM" ]] && rm -rf "${CLAIM_DIR}/${CURRENT_CLAIM}.d"
  CURRENT_CLAIM=""
}
# install_review_claim <claim dir> -> 0 when this daemon now holds it. The claim is built aside with its owner file and renamed into place: rename fails on a claim that
# exists, so one daemon wins, and a claim is never seen without its owner (same layout and rule as src/record-claim.js).
install_review_claim() {
  local d="$1" stage
  stage="${CLAIM_DIR}/.${d##*/}.stage-${BASHPID}-${RANDOM}"
  mkdir "$stage" 2>/dev/null || return 1
  printf '%s %s\n' "$$" "$INSTANCE_ID" > "${stage}/owner"
  mv -T "$stage" "$d" 2>/dev/null && return 0
  rm -rf "$stage"
  return 1
}
claim_review_item() {
  local name="$1" d="${CLAIM_DIR}/${1}.d" owner owner_pid age tomb
  mkdir -p "$CLAIM_DIR" 2>/dev/null
  if install_review_claim "$d"; then CURRENT_CLAIM="$name"; return 0; fi
  owner="$(cat "${d}/owner" 2>/dev/null)"; owner_pid="${owner%% *}"
  age=$(( $(date +%s) - $(stat -c %Y "$d" 2>/dev/null || date +%s) ))
  if (( age < 10800 )); then
    [[ -n "$owner_pid" ]] || return 1                 # just released, or being taken over: another daemon is acting on it
    kill -0 "$owner_pid" 2>/dev/null && return 1      # another live daemon is reviewing it
  fi
  # Stale. One daemon at a time takes it over: the marker is created exclusively, then the owner is read again, so a claim somebody else has just made is left alone.
  mkdir "${d}/.takeover" 2>/dev/null || (( age >= 10800 )) || return 1
  if [[ "$(cat "${d}/owner" 2>/dev/null)" != "$owner" ]]; then rmdir "${d}/.takeover" 2>/dev/null; return 1; fi
  tomb="${CLAIM_DIR}/.${name}.d.tomb-${BASHPID}-${RANDOM}"
  mv -T "$d" "$tomb" 2>/dev/null || return 1
  rm -rf "$tomb"
  if install_review_claim "$d"; then CURRENT_CLAIM="$name"; return 0; fi
  return 1
}
trap release_current_claim EXIT

# The standing daemon ends itself before it takes more work when a script it loaded has changed; the watchdog starts it again at once on the new code
# ('restarting' heartbeat, src/dead-process-check.js). A --once tick is a fresh process anyway.
leave_if_scripts_changed() {
  "$ONCE" && return 0
  loaded_scripts_changed || return 0
  printf '[review-%s] a script it loaded has changed on disk -- exiting so the watchdog starts it on the new code.\n' "$INSTANCE_ID" >&2
  write_heartbeat_file "$INSTANCE_ID" "restarting" "${LOCAL_MODEL:-}" "" "" "$STARTED_AT"
  exit 0
}

# Re-read a dashboard model-override for THIS instanceId once per tick (Workers tab
# dropdown, 2026-08-18) -- exports LOCAL_MODEL for this tick so every write_heartbeat_file
# and review-task.js call below picks it up automatically; no per-call-site change needed.
# Reviewer is always Ornith (never Claude), unlike local-worker.sh's two lanes, so this is
# the simpler single-model version of that script's refresh_active_model.
capture_base_local_model
refresh_active_model() {
  LOCAL_MODEL="$(effective_local_model "$INSTANCE_ID")"       # the dashboard override, else the launch model: removing an override puts the reviewer back
  export LOCAL_MODEL
}

# Borrow a tick from another suite project when this reviewer's own review/ queue is empty (docs/design-notes/idle-pool-borrowing.md): same walk as
# local-worker.sh's borrow_from_pool, tracked under the 'reviewer' role so a project the WORKER found empty is still visible here.
borrow_review_from_pool() {
  [[ "${AGENT_MANAGER_POOL_BORROW:-true}" != "false" ]] || return 0
  local pipes=() env_args=() pipe rc
  mapfile -t pipes < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --labels reviewer 2>>"$LOG_FILE")
  for pipe in "${pipes[@]}"; do
    [[ -n "$pipe" ]] || continue
    env_args=()
    mapfile -t env_args < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --env-args "$pipe" "$INSTANCES_DIR" 2>>"$LOG_FILE")
    (( ${#env_args[@]} > 0 )) || continue
    printf '[review-%s] home project has nothing to review -- borrowing a tick from %s\n' "$INSTANCE_ID" "$pipe"
    rc=0
    env "${env_args[@]}" AGENT_MANAGER_BORROWED_TICK=true bash "${SCRIPT_DIR}/review-runner.sh" "$INSTANCE_ID" --once || rc=$?
    if (( rc == 10 )); then
      node "${PACKAGE_SRC_DIR}/pool-projects.js" --mark "$pipe" reviewer >>"$LOG_FILE" 2>&1 || true
      did_work=true
      return 0
    fi
    if (( rc != 0 )); then printf '[review-%s] borrowed tick from %s exited %s (treated as empty)\n' "$INSTANCE_ID" "$pipe" "$rc" >&2; fi
    node "${PACKAGE_SRC_DIR}/pool-projects.js" --mark-empty "$pipe" reviewer >>"$LOG_FILE" 2>&1 || true
  done
  return 0
}

# Stalled reviews (2026-11-10): a record that has waited 10+ minutes in ANY registered project's review/ with no live claim gets ONE 'review-stalled' history event
# (and one log line per record per hour) naming why this reviewer is not reviewing it. Piggybacks on this tick -- no timer. src/pool-projects.js noteStalledReviews.
note_stalled_reviews() {
  local reason="$1"
  AGENT_MANAGER_INSTANCES_DIR="$INSTANCES_DIR" node "${PACKAGE_SRC_DIR}/pool-projects.js" --note-stalled-reviews "$PIPELINE_DIR" "$reason" >>"$LOG_FILE" 2>&1 || true
}

# Critical-first borrow (2026-12-25, HUB1117 follow-up): at tick start, BEFORE premium reach, use src/critical-review-pick.js to find the oldest
# unclaimed critical draft in any other registered project. If one exists elsewhere AND the home review/ holds no critical draft, run ONE borrowed
# --once review tick for that draft (same shape as borrow_premium_review_from_projects: picker → env-args → --once child) and end the tick. A home
# critical draft still wins the tie between two criticals (the picker's oldest-first rule picks the older of home vs. borrowed; if home's critical is
# older the picker returns home and this function returns 1 so the borrow is skipped). Reuses the picker; does not write a second rule for what is critical.
# Failure states: failed lookup, empty lookup, home holds a critical draft, or borrowed tick reviewed nothing -- all leave the tick as it is today (no
# borrow, continue to premium / home scan). Kill switch AGENT_MANAGER_CRITICAL_REACH=false.
borrow_critical_review_from_projects() {
  [[ "${AGENT_MANAGER_CRITICAL_REACH:-true}" != "false" ]] || return 1
  local pick
  pick="$(node "${PACKAGE_SRC_DIR}/critical-review-pick.js" "$PIPELINE_DIR" "$INSTANCES_DIR" 2>>"$LOG_FILE")" || return 1
  [[ -n "$pick" ]] || return 1
  local project name
  IFS=$'\t' read -r project name <<< "$pick"
  # Picker returned a critical draft in this home project -- home critical goes first, no borrow.
  if [[ "$project" == "$PIPELINE_DIR" ]]; then
    return 1
  fi
  # Check whether home review/ holds any critical draft (reuse the picker, scoped to home only).
  local home_pick
  home_pick="$(node -e 'const {pickCriticalReview}=require(process.argv[1]);const r=pickCriticalReview(process.argv[2],process.argv[3],{projects:[{pipelineDir:process.argv[2]}]});process.stdout.write(r?"found":"");' "${PACKAGE_SRC_DIR}/critical-review-pick.js" "$PIPELINE_DIR" "$INSTANCES_DIR" 2>>"$LOG_FILE")"
  if [[ "$home_pick" == "found" ]]; then
    return 1   # home holds a critical draft: it wins the tie, the home scan reviews it
  fi
  local env_args=()
  mapfile -t env_args < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --env-args "$project" "$INSTANCES_DIR" 2>>"$LOG_FILE")
  (( ${#env_args[@]} > 0 )) || return 1
  printf '[review-%s] home has no critical review -- borrowing a CRITICAL review tick from %s\n' "$INSTANCE_ID" "$project"
  local rc=0
  env "${env_args[@]}" AGENT_MANAGER_BORROWED_TICK=true bash "${SCRIPT_DIR}/review-runner.sh" "$INSTANCE_ID" --once || rc=$?
  if (( rc == 10 )); then
    did_work=true
    return 0
  fi
  if (( rc != 0 )); then printf '[review-%s] critical review tick from %s exited %s (treated as empty)\n' "$INSTANCE_ID" "$project" "$rc" >&2; fi
  return 1
}

# urgent_review_elsewhere -> 0 when another registered project holds a critical or premium draft no live reviewer has claimed. Asked between two items of the home list,
# before an ordinary one: the borrow calls run only at the start of a tick, and a tick drains the whole home list (seen 2026-12-26: a critical draft waited 40+ minutes behind
# ordinary home drafts). Leaving the list is enough: the next tick starts at once and its borrow calls take the draft. A failed lookup is 1: the home list goes on.
# With the word `critical` only a critical draft counts: asked that way before a PREMIUM home item, so a critical draft elsewhere does not wait behind a long premium list.
urgent_review_elsewhere() {
  local pick=''
  if [[ "${AGENT_MANAGER_CRITICAL_REACH:-true}" != "false" ]]; then
    pick="$(node "${PACKAGE_SRC_DIR}/critical-review-pick.js" "$PIPELINE_DIR" "$INSTANCES_DIR" 2>>"$LOG_FILE")" || pick=''
    if [[ "$pick" == *$'\t'* && "${pick%%$'\t'*}" != "$PIPELINE_DIR" ]]; then return 0; fi
  fi
  if [[ "${1:-}" != critical && "${AGENT_MANAGER_PREMIUM_REACH:-true}" != "false" ]]; then
    [[ -n "$(node "${PACKAGE_SRC_DIR}/pool-projects.js" --premium-projects reviewer 2>>"$LOG_FILE")" ]] && return 0
  fi
  return 1
}

# Premium reach (2026-10-18, Grimmethy: "premium priority tasks happen regardless of what project repo is currently selected (currently
# selected repo still wins the tie)"). Called by the daemon BEFORE its home review scan: when the home review/ holds no premium task and
# another registered project (pooled or not) does, run ONE premium-only --once review tick there (least-recently-premium-borrowed first) and
# return 0; the caller then ends this tick. A project whose tick reviewed nothing is backed off for the reviewer role. Every premium borrow is
# a 'premium-borrow' event in the HOME pipeline history. Kill switch AGENT_MANAGER_PREMIUM_REACH=false. Same shape as local-worker.sh's.
borrow_premium_review_from_projects() {
  [[ "${AGENT_MANAGER_PREMIUM_REACH:-true}" != "false" ]] || return 1
  local pipes=() env_args=() pipe rc
  if node "${PACKAGE_SRC_DIR}/pool-projects.js" --has-premium "$PIPELINE_DIR" reviewer 2>>"$LOG_FILE"; then
    return 1   # the home review/ holds a premium task: it wins the tie, the home scan reviews it
  fi
  mapfile -t pipes < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --premium-projects reviewer 2>>"$LOG_FILE")
  for pipe in "${pipes[@]}"; do
    [[ -n "$pipe" ]] || continue
    env_args=()
    mapfile -t env_args < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --env-args "$pipe" "$INSTANCES_DIR" 2>>"$LOG_FILE")
    (( ${#env_args[@]} > 0 )) || continue
    printf '[review-%s] home has no premium review -- borrowing a PREMIUM review tick from %s\n' "$INSTANCE_ID" "$pipe"
    rc=0
    env "${env_args[@]}" AGENT_MANAGER_PREMIUM_ONLY_TICK=true AGENT_MANAGER_BORROWED_TICK=true bash "${SCRIPT_DIR}/review-runner.sh" "$INSTANCE_ID" --once || rc=$?
    if (( rc == 10 )); then
      node "${PACKAGE_SRC_DIR}/pool-projects.js" --mark-premium "$pipe" reviewer "$PIPELINE_DIR" >>"$LOG_FILE" 2>&1 || true
      did_work=true
      return 0
    fi
    if (( rc != 0 )); then printf '[review-%s] premium review tick from %s exited %s (treated as empty)\n' "$INSTANCE_ID" "$pipe" "$rc" >&2; fi
    node "${PACKAGE_SRC_DIR}/pool-projects.js" --mark-premium-empty "$pipe" reviewer >>"$LOG_FILE" 2>&1 || true
  done
  return 1
}

while :; do
  [[ "$STOP_REQUESTED" == 1 ]] && break                                       # a TERM/INT arrived: finish the previous tick (its approve/block move is done) and leave
  leave_if_scripts_changed
  LAST_TICK_START="$(date +%s)"; LAST_TICK_START_MS="$(date +%s%3N)"                 # the idle wait measures its minimum gap from here and reports any review item that arrived after it (catch-up)
  # infinite iteration until script exits (or is SIGTERM'd by system). Bash doesn't have Python-style 'while True:' so uses ':' no-op as condition which always returns 0=success so loop body executes forever; same semantic effect of PowerShell's `$true` boolean we use above.
  refresh_active_model                                                          # pick up a dashboard model-override change (or its removal) before this tick does any real work.
  printf '[review-%s] tick: scanning queue/review/ for items to review...\n' "$INSTANCE_ID"    # status message echoing what the loop is doing — same info PowerShell logs via `Write-Verbose "Scanning $draftingPath..."`. Using printf not echo so format strings like '%d' don't get interpreted as %d literally (bash's echo sometimes enables escape sequences depending on shell; more portable via printf).
  write_heartbeat_file "$INSTANCE_ID" "idle" "${LOCAL_MODEL:-}" "" "" "$STARTED_AT"   # previously never called anywhere in this script -- the dashboard's Workers tab had no way to know this instance existed even while it was (uselessly) spinning at ~100% CPU.

  review_dir="${QUEUE_DIR}/review"                          # queue/review/ -- the real stage name from task-sources.js's QUEUE_STATES, and where local-worker.sh's own draft pass now files a task once it's ready (status "needs-review"). Was previously scanning queue/drafting/<instance>/ for a needs-review flag local-worker.sh never actually set there -- see git history for that dead end.

  [[ -d "$review_dir" && -r "$review_dir" ]] || { if "$ONCE"; then exit 0; fi; sleep "${ORC_TICK_SECS:-30}"; continue; }    # skip tick if review/ doesn't exist or isn't readable yet (e.g. no draft has ever reached review/) — same defensive early-exit as PowerShell's `if (-not (Test-Path $Drafts) ) { continue }` pattern. Sleep first so this path can't busy-spin.

  # ComfyUI GPU lease (agent-manager-common.sh's comfyui_lease_held) -- PromptForge owns
  # the GPU for an image generation this tick.
  if comfyui_lease_held "${OLLAMA_URL:-http://localhost:11434}"; then
    printf '[review-%s] yielding this tick -- PromptForge holds the GPU (comfyui-lease).\n' "$INSTANCE_ID" >&2
    note_stalled_reviews 'PromptForge holds the GPU (comfyui-lease), so reviewers are yielding'
    lane_note_gpu_pause "$INSTANCE_ID" "${LOCAL_MODEL:-}" "$STARTED_AT"   # heartbeat says "paused" (Workers tab) and remembers to warm the model up afterwards
    if "$ONCE"; then exit 0; fi
    sleep "${ORC_TICK_SECS:-30}"
    continue
  fi
  lane_warm_after_pause "$INSTANCE_ID" "${LOCAL_MODEL:-}" "$STARTED_AT"   # no-op unless the lease was just released: reload the model before reviewing

  # Yield this tick while host RAM is exhausted (mem-guard.js; asks ComfyUI to unload first).
  # 2026-11-10 (owner: "premium reviews can run under tight pressure"): under a TIGHT marker (never critical) a waiting premium review is still reviewed --
  # premium items only, one per tick. Kill switch AGENT_MANAGER_PREMIUM_REVIEW_UNDER_TIGHT=false. src/pool-projects.js premiumMayRunUnderPressure.
  # PREMIUM_ONLY is assigned only at the top of this script (once per process, from the borrowed-child env) and never inside this loop, so this per-tick copy
  # cannot carry a value over from an earlier tick; only the pressure block below may raise it, and only for this tick.
  TICK_PREMIUM_ONLY="$PREMIUM_ONLY"; UNDER_PRESSURE=false; TICK_NODE_DRAFT_ONLY=false
  if mem_pressure_high; then
    mem_state="$(mem_marker_state 2>/dev/null || echo tight)"
    if node "${PACKAGE_SRC_DIR}/pool-projects.js" --premium-under-pressure "$PIPELINE_DIR" "$mem_state" 2>>"$LOG_FILE"; then
      TICK_PREMIUM_ONLY=true; UNDER_PRESSURE=true
    elif [[ "$mem_state" == critical ]] && node "${PACKAGE_SRC_DIR}/node-draft-pressure.js" "$PIPELINE_DIR" "$mem_state" "$(mem_marker_num swap_free_mb)" "$(mem_marker_num available_mb)" "$(mem_marker_num mem_full)" "$(mem_marker_num io_full)" 2>>"$LOG_FILE"; then
      # 2026-11-12: critical ONLY through the swap backstop (swap gone, >= 1 GB free, no real stall) and a draft from another machine is waiting: review it, one per tick.
      # Kill switch AGENT_MANAGER_NODE_DRAFT_REVIEW_UNDER_SWAP_CRITICAL=false. src/node-draft-pressure.js.
      TICK_NODE_DRAFT_ONLY=true; UNDER_PRESSURE=true
    else
      printf '[review-%s] yielding this tick -- host RAM pressure (see mem-guard in the log).\n' "$INSTANCE_ID" >&2
      note_stalled_reviews "host memory pressure ($mem_state), so reviewers are yielding their ticks"
      if "$ONCE"; then exit 0; fi
      sleep "${ORC_TICK_SECS:-30}"
      continue
    fi
  fi

  # GPU headroom check -- review's own majorityVote call spends real Ollama calls too
  # (n=3 votes per item), same starvation risk local-worker.sh's tick guards against;
  # see gpu-guard.js's header for the live incident this responds to. Best-effort, never
  # blocks the tick.
  node "${PACKAGE_SRC_DIR}/gpu-guard.js" >>"$LOG_FILE" 2>&1 || true

  did_work=false                                                                 # tracks whether this tick actually reviewed anything -- drives the idle-only backoff at the bottom of the loop (see its own comment).

  # Critical-first borrow: another project's critical review goes before this reviewer's home reviews (home critical still wins -- see the function). Runs BEFORE premium reach so a critical item in another project is reviewed before a home premium one.
  if ! "$ONCE"; then note_stalled_reviews 'no live reviewer has claimed it yet'; fi
  if ! "$ONCE" && borrow_critical_review_from_projects; then sleep 1; continue; fi

  # Premium reach: another project's premium review goes before this reviewer's home REGULAR reviews (home premium still wins -- see the function).
  if ! "$ONCE" && borrow_premium_review_from_projects; then sleep 1; continue; fi
  items=()
  declare -A item_reason=()                                                      # file name -> critical | premium | rest, from review-picker.js below; empty when it did not run
  while IFS= read -r name; do
    [[ "$name" == *.json ]]                                                    || continue        # only process JSON files, same filter as local-worker.sh's own claim loop (and same class of bug fixed there: a bare `!` would silently skip every real task file).
    items+=("$name")
  done < <(if "$TICK_NODE_DRAFT_ONLY"; then ls -1tr "$review_dir" 2>/dev/null | filter_node_draft_names "$review_dir"; elif "$TICK_PREMIUM_ONLY"; then ls -1tr "$review_dir" 2>/dev/null | filter_premium_names "$review_dir"; else ls -1tr "$review_dir" 2>/dev/null | order_blocking_first; fi)   # -t: sort by mtime; -r: reverse (oldest first) -- see this loop's own comment below for why lexical order was wrong.

  # Iterate each item currently sitting in review/, oldest-first BY FILE MTIME (fixed
  # 2026-08-20, Grimmethy: "we need to build this sort of analysis into the daily report"
  # -- the new Queue Health section immediately caught 3 research_task items that had sat
  # in review/ untouched since 2026-08-17, three days, well after the reviewer-starvation
  # fix landed and was confirmed working. Root cause: this used to sort by plain `ls -1`
  # lexical filename order on the theory that "task ids embed a creation timestamp, so
  # lexical order is already chronological" -- true only WITHIN one source's own id
  # scheme, false across different source prefixes: "observability-*" sorts before
  # "research-*" alphabetically regardless of actual age, so a steady stream of newer
  # observability_review items (55 in the last 11h alone) perpetually pushed the 3 much
  # older research items to the back of every single tick's scan. mtime is a real,
  # source-agnostic ordering.) Same "drain the whole backlog before the next tick" choice
  # local-worker.sh's claim loop makes, rather than review-runner.ps1's one-per-invocation
  # pacing (that script relies on its OWN outer loop calling Invoke-ReviewPass again
  # immediately after an 'approved' result; this script's single `while :; do ... sleep
  # 30; done` loop has no equivalent fast-repeat path, so processing the whole snapshot
  # per tick is what keeps a backlog from taking N*30s longer than it needs to).
  # Critical-first order (HUB1117): review-picker.js reorders the mtime list above (critical task and its hub pieces first, then premium, then the rest).
  # Skipped in the filter-only modes, which already narrow the list. The slot path is resolved by critical-state.js (_statePath) and read by review-picker.js.
  if ! { "$TICK_NODE_DRAFT_ONLY" || "$TICK_PREMIUM_ONLY"; } && (( ${#items[@]} > 1 )); then
    # The slot path comes from critical-state.js _statePath (the same resolver the writer uses), so the picker never reads a different folder than the one that is written.
    critical_state_file="$(node -e 'process.stdout.write(require(process.argv[1] + "/critical-state.js")._statePath(process.argv[2]))' "${PACKAGE_SRC_DIR}" "$PIPELINE_DIR" 2>>"$LOG_FILE")" || critical_state_file=""
    picker_out="$(node "${PACKAGE_SRC_DIR}/review-picker.js" "$review_dir" "$critical_state_file" "$(basename "$PIPELINE_DIR")" 2>>"$LOG_FILE")" || picker_out=""
    if [[ -n "$picker_out" ]]; then
      items=()
      while IFS=$'\t' read -r p_proj p_name p_id p_reason p_passed; do
        [[ -n "$p_name" ]] || continue
        items+=("$p_name"); item_reason["$p_name"]="$p_reason"
        printf 'picked %s/%s reason=%s\n' "$p_proj" "$p_id" "$p_reason" >>"$LOG_FILE"
        if [[ "$p_reason" == critical ]] && (( p_passed > 0 )); then
          printf 'critical-first: moved %s ahead of %s items\n' "$p_id" "$p_passed" >>"$LOG_FILE"
        fi
      done <<< "$picker_out"
    fi
  fi
  # Review path is single-lane: the reviewer is always Ornith (see header, line 96), so no lane gate applies to this loop.
  # Model-server pre-flight (step 2 of 3): if the Ollama endpoint is unreachable, claim nothing this pass. The probe is one bounded node call
  # (checkOllamaReachable's own 5000 ms socket timeout is the bound). Emptying items leaves the rest of the tick (idle wait, --once exit) unchanged.
  if (( ${#items[@]} > 0 )); then
    ollama_probe_url="${OLLAMA_URL:-http://localhost:11434}"
    if ! node -e 'const {checkOllamaReachable}=require(process.argv[1]);checkOllamaReachable(process.argv[2]).then(()=>process.exit(0),()=>process.exit(1))' "${PACKAGE_SRC_DIR}/ollama-health.js" "$ollama_probe_url" >>"$LOG_FILE" 2>&1; then
      printf '[review-%s] model server unreachable: %s -- claiming nothing this pass.\n' "$INSTANCE_ID" "$ollama_probe_url" >>"$LOG_FILE"
      write_heartbeat_file "$INSTANCE_ID" "model server unreachable: ${ollama_probe_url}" "${LOCAL_MODEL:-}" "" "" "$STARTED_AT"
      items=()
    fi
  fi
  for name in "${items[@]}"; do
    release_current_claim                                                      # the previous item's approve/block move is done by now -- see claim_review_item
    [[ "$STOP_REQUESTED" == 1 ]] && break                                     # TERM/INT during the previous item: its move is done, so stop before claiming another
    leave_if_scripts_changed
    urgent_scope=''; [[ "${item_reason[$name]:-rest}" == premium ]] && urgent_scope=critical
    if "$did_work" && ! "$ONCE" && [[ "${item_reason[$name]:-rest}" != critical ]] && urgent_review_elsewhere "$urgent_scope"; then
      printf '[review-%s] another project holds a critical or premium review -- leaving the home list, the next tick takes it\n' "$INSTANCE_ID"
      break
    fi
    file="${review_dir}/${name}"
    [[ -f "$file" && -s "$file" ]]                                             || continue        # skip non-file / empty (likely mid-write by another process) — same safety check local-worker.sh's claim loop uses.

    # Deferred review (HUB0847 3/4): a task whose reviewDeferUntil is still in the future (set by the plan-limit branch) is skipped this tick, before
    # any claim or review call. A past or absent reviewDeferUntil is cleared in the same queue-owner write that starts the attempt, so it resumes on this tick.
    defer_gate="$(node -e '
      const qo = require(process.argv[1]);
      const {isDeferred} = require(process.argv[2]);
      const file = process.argv[3];
      const pipelineDir = process.argv[4];
      let id = "";
      try { id = JSON.parse(require("fs").readFileSync(file, "utf8")).id || ""; } catch (e) {}
      const loc = id ? qo.find(id, {pipelineDir, from: "review"}) : null;
      if (!loc) { console.log("go"); process.exit(0); }
      const rec = loc.data;
      if (isDeferred({deferUntil: rec.reviewDeferUntil}, Date.now())) { console.log("defer " + rec.reviewDeferUntil); process.exit(0); }
      if (rec.reviewDeferUntil) qo.update(id, {reviewDeferUntil: null}, {pipelineDir, from: "review"});
      console.log("go");
    ' "${PACKAGE_SRC_DIR}/queue-owner.js" "${PACKAGE_SRC_DIR}/review-quota.js" "$file" "$QUEUE_DIR/.." 2>>"$LOG_FILE")" || defer_gate="go"
    if [[ "$defer_gate" == defer* ]]; then
      printf '[review-%s] %s deferred by a plan limit until %s -- skipped this tick, stays in review/\n' "$INSTANCE_ID" "$name" "${defer_gate#defer }" >&2
      continue
    fi

    claim_review_item "$name" || continue                                      # another review daemon has it
    [[ -f "$file" && -s "$file" ]]                                             || continue        # it moved between our listing and our claim
    task_id="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(o.id||"")}catch(e){}' "$file" 2>/dev/null)"

    # Loop detector (HUB1120 3/4): skip an item whose record is unchanged since its last recorded review result (queue-owner lastOutcome),
    # so a re-queued-but-identical item is not re-reviewed forever. Exit 3 = skip; any other exit (0, 2, anything else) proceeds as normal.
    # Skips are noticed in queue/loop-notices.jsonl -- filter that file by taskId to find a wrongly dismissed item. The check is per item, inline on the
    # claim, with no timer. Skip uses continue so the next item is still considered (never break/exit). Checked for both review outcomes at claim time.
    skip_unchanged=false
    for loop_outcome in approved blocked; do
      rc=0
      if [[ -n "$task_id" ]]; then node "${SCRIPT_DIR}/../src/loop-detector.js" "$task_id" "$loop_outcome" >>"$LOG_FILE" 2>&1 || rc=$?; fi
      if (( rc == 3 )); then skip_unchanged=true; break; fi
    done
    if [[ "$skip_unchanged" == true ]]; then
      printf '[review-%s] skipping %s -- unchanged since its last review result (loop-detector)\n' "$INSTANCE_ID" "$name" >&2
      continue
    fi

    # 2026-08-27, Grimmethy: "Review should never be gated behind claude. Please allow
    # the local model to review them." Review-task.js's own majorityVote call is now
    # ALWAYS the local backend (see its own matching comment) -- never Claude, regardless
    # of the task's registered reasoning tier. There is therefore no Claude rate-limit
    # gate here any more: this used to skip an item whenever Claude was paused/rate-
    # limited on the theory that a high-tier item's review vote would also call Claude,
    # but that was never actually true in practice (review-task.js's own require graph
    # never loaded the tier registry that theory depended on) -- the net effect of the
    # old gate was real, immediately-reviewable local work sitting unreviewed for hours
    # any time Claude happened to be paused, confirmed live via a multi-hour
    # queue/review/ backlog with items unreviewed since 2026-08-25.
    if "$UNDER_PRESSURE"; then if "$TICK_NODE_DRAFT_ONLY"; then printf '[review-%s] swap-only critical memory pressure: reviewing node draft %s anyway\n' "$INSTANCE_ID" "$name" >&2; else printf '[review-%s] tight memory pressure: reviewing premium item %s anyway\n' "$INSTANCE_ID" "$name" >&2; fi; fi
    printf '[review-%s] reviewing %s\n' "$INSTANCE_ID" "$name" >&2
    # No lock around the review: every model call inside it takes the endpoint's lease itself (src/ollama-http.js), in class 'review'. Until 2026-12-30 the lock was held for
    # the whole review, also while it only ran tests, and the card stood idle with the lanes waiting. A lease that is not granted in time still reads "timed out" and is
    # requeued as an infra failure below.
    write_heartbeat_file "$INSTANCE_ID" "working" "${LOCAL_MODEL:-}" "$task_id" "review" "$STARTED_AT"
    review_result="$(AGENT_MANAGER_LEASE_CLASS=review node "${REVIEW_TASK_JS:-${PACKAGE_SRC_DIR}/review-task.js}" "$file" 2>>"$LOG_FILE")"
    review_succeeded="$(echo "$review_result" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.succeeded?"true":"false")}catch(e){console.log("false")}')"
    review_verdict="$(echo "$review_result" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.verdict||"")}catch(e){console.log("")}')"

    if [[ "$review_succeeded" == "true" && "$review_verdict" == "approved" ]]; then
      # 2026-12-08, FF-4/4a: migrated from review-move.js (direct mv + fs.writeFileSync) to queue-owner.move() -- single owner for all queue folder writes, atomic by hard-link+rename, quarantine on clash to queue/clash/ (never clobbers an existing dest).
      move_out="$(node -e "const r=require(process.argv[1]).move(process.argv[2], process.argv[3], {pipelineDir: process.argv[4], from: 'review'});process.stdout.write(r.moved?'moved':r.reason+(r.reason==='raced'?' (the target folder already holds this id, so the copy in review/ was removed)':r.quarantine?' (set aside at '+r.quarantine+')':''))" "${PACKAGE_SRC_DIR}/queue-owner.js" "$task_id" "approved" "$QUEUE_DIR/..")"
      if [[ "$move_out" == "moved" ]]; then
        printf '[review-%s] approved %s -- queued for apply-task.sh\n' "$INSTANCE_ID" "$task_id"
      else
        printf '[review-%s] approved %s but it was NOT moved to approved/: %s\n' "$INSTANCE_ID" "$task_id" "${move_out:-the move failed, see the error above}" >&2
      fi
    elif [[ "$review_succeeded" == "true" && "$review_verdict" == "needs-work" ]]; then
      # 2026-12-06 (operator option 2): review-task.js returns needs-work for an adhoc implement draft that holds no code and no diff (emptyAdhocDraftReason), before any vote. Move it to blocked/ with the review's own reason as blockedReason (reasons[0], else blockedReason, else a 'the review gave no reason' note -- never claiming an empty draft unless the review said so) so the existing blocked-retry path redrafts it with that reason as feedback.
      review_reason="$(echo "$review_result" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log((o.reasons&&o.reasons[0])||o.blockedReason||"the review gave no reason")}catch(e){console.log("the review gave no reason")}')"
      nw_out="$(node -e 'const qo=require(process.argv[1]);const id=process.argv[2];const pd=process.argv[3];const reason=process.argv[4];const u=qo.update(id,{blockedReason:reason,blockedStage:"review",blockedAt:new Date().toISOString()},{pipelineDir:pd,from:"review"});const m=qo.move(id,"blocked",{pipelineDir:pd,from:"review"});process.stdout.write(u.updated&&m.moved?"ok":"update "+(u.updated?"ok":"failed ("+u.reason+")")+", move "+(m.moved?"ok":"failed ("+m.reason+")"))' "${PACKAGE_SRC_DIR}/queue-owner.js" "$task_id" "$QUEUE_DIR/.." "$review_reason")"
      if [[ "$nw_out" == "ok" ]]; then
        printf '[review-%s] needs-work %s: %s -- moved to blocked/ for redraft\n' "$INSTANCE_ID" "$task_id" "$review_reason" >&2
      else
        printf '[review-%s] needs-work %s: %s -- NOT completed (%s); the record may be partly updated\n' "$INSTANCE_ID" "$task_id" "$review_reason" "$nw_out" >&2
      fi
    elif [[ "$review_succeeded" == "true" && "$review_verdict" == "blocked" ]]; then
      # 2026-12-08, FF-4/4a: migrated from review-move.js (direct mv + fs.writeFileSync) to queue-owner.move() -- single owner for all queue folder writes, atomic by hard-link+rename, quarantine on clash to queue/clash/ (never clobbers an existing dest).
      move_out="$(node -e "const r=require(process.argv[1]).move(process.argv[2], process.argv[3], {pipelineDir: process.argv[4], from: 'review'});process.stdout.write(r.moved?'moved':r.reason+(r.reason==='raced'?' (the target folder already holds this id, so the copy in review/ was removed)':r.quarantine?' (set aside at '+r.quarantine+')':''))" "${PACKAGE_SRC_DIR}/queue-owner.js" "$task_id" "blocked" "$QUEUE_DIR/..")"
      if [[ "$move_out" == "moved" ]]; then
        printf '[review-%s] blocked %s: %s\n' "$INSTANCE_ID" "$task_id" "$review_result" >&2
      else
        printf '[review-%s] blocked %s but it was NOT moved to blocked/: %s -- review: %s\n' "$INSTANCE_ID" "$task_id" "${move_out:-the move failed, see the error above}" "$review_result" >&2
      fi
    elif grep -qE "the Forge family holds the GPU" <<< "$review_result"; then
      # Forge GPU session (2026-10-14): local-client.js refused to START a model call because PromptForge holds the GPU (comfyui-lease)
      # -- src/gpu-guard.js ForgePauseError / FORGE_PAUSE_MESSAGE. Not a failure and not an outage but a deliberate, open-ended pause
      # (a Forge session lasts 20 min idle to 4 h), so: NO reviewFailureCount increment, NO infra-requeue round, NO block. The review
      # stays in review/ and is picked up again once the lease clears; the next ticks yield at the top while it holds. Mirrors the
      # matching branch in local-worker.sh; the pattern is the FORGE_PAUSE_MESSAGE text, pinned by src/local-client-forge-pause.test.js.
      printf '[review-%s] review paused for a Forge GPU session -- not counted as a failure; %s stays in review/\n' "$INSTANCE_ID" "$task_id" >&2
    elif grep -qE "Unknown task domain:" <<< "$review_result"; then
      # Config failure (2026-10-26): the pipeline's task-domains.json lacks this task's domain. Three new project pipelines were provisioned with
      # only "default", so every adhoc review failed here 5-7 times, was blocked as "review call failed N times in a row", and was finally
      # flagged retries-exhausted / capability-ceiling although the implementation was complete. This is neither a model failure nor an infra
      # outage, and retrying cannot fix it: NO reviewFailureCount increment, NO infra-requeue round, NO block. The task stays in review/ (the
      # failure happens before any model call, so a tick costs nothing) and ONE history note says what to run; the fix is
      # scripts/ensure-task-domains.sh <pipeline dir>, after which the next tick reviews it normally. Pinned by src/review-config-failure.test.js.
      printf '[review-%s] cannot review %s: %s -- a configuration problem, not counted as a failure; it stays in review/ (run scripts/ensure-task-domains.sh on this pipeline)\n' "$INSTANCE_ID" "$task_id" "$review_result" >&2
      # 2026-12-08, FF-4/4a: migrated from inline fs.writeFileSync to queue-owner.update() -- the write is now atomic (writeJsonAtomic: tmp + rename) and the record's current location is resolved by scanning every queue folder, never trusted from a passed path.
      node -e '
        const qo = require(process.argv[1]);
        const taskId = process.argv[2];
        const pipelineDir = process.argv[3];
        const loc = qo.find(taskId, {pipelineDir, from: "review"});
        if (!loc) process.exit(0);
        const rec = loc.data;
        rec.history = rec.history || [];
        const last = rec.history[rec.history.length - 1];
        if (!last || last.stage !== "config-error") {
          rec.history.push({ stage: "config-error", at: new Date().toISOString(), detail: "review cannot run: the pipeline task-domains.json does not list this task domain -- run scripts/ensure-task-domains.sh <pipeline dir>; not counted as a failure" });
          qo.update(taskId, { history: rec.history }, { pipelineDir, from: "review" });
        }
      ' "${PACKAGE_SRC_DIR}/queue-owner.js" "$task_id" "$QUEUE_DIR/.."
    elif hold_note="$(printf '%s' "$review_result" | node "${PACKAGE_SRC_DIR}/review-call-failure.js" classify --url "${OLLAMA_URL:-}" 2>>"$LOG_FILE")"; [[ -n "$hold_note" ]]; then
      # Wrong model URL (2026-12-19): an 'Ollama HTTP 404' that is not Ollama's own "model ... not found" means OLLAMA_URL is not a model server (script lanes
      # worker-tuner / worker-uiconf pointed at the GPU broker and the dashboard; every vote 404'd and the task was blocked after 5). The URL is wrong, not
      # the task: NO reviewFailureCount increment, NO infra-requeue round, NO block; the item stays in review/ and the note names the URL
      # (src/review-call-failure.js; a node failure prints nothing and the failure is counted as before). Pinned by scripts/review-404.test.js.
      printf '[review-%s] %s; %s stays in review/\n' "$INSTANCE_ID" "$hold_note" "$task_id" >&2
    elif printf '%s' "$review_result" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));process.exit(o.succeeded===false && /^connect (EHOSTUNREACH|ECONNREFUSED|ENETUNREACH)/.test(String(o.reason||""))?0:1)}catch(e){process.exit(1)}'; then
      # Model server unreachable mid-review (2026-12-22): the host is off or the network path is gone (reviewer-p40 against a switched-off P40 failed every
      # vote with 'connect EHOSTUNREACH' and blocked critical tasks). The task is fine and a retry cannot help, so: release the claim at once so another
      # reviewer can take the item, write the unreachable heartbeat, and count NOTHING -- NO reviewFailureCount increment, NO reviewInfraRequeueCount round, NO block.
      # Stop claiming for this pass (break); the pre-claim probe keeps the next pass from claiming while the server is down. Pinned by src/review-reachability.test.js.
      unreachable_url="${OLLAMA_URL:-http://localhost:11434}"
      printf '[review-%s] model server unreachable: %s -- releasing %s unreviewed, not counted as a failure; it stays in review/\n' "$INSTANCE_ID" "$unreachable_url" "$task_id" >&2
      release_current_claim
      write_heartbeat_file "$INSTANCE_ID" "model server unreachable: ${unreachable_url}" "${LOCAL_MODEL:-}" "" "" "$STARTED_AT"
      break
    elif quota_resume="$(printf '%s' "$review_result" | node "${PACKAGE_SRC_DIR}/draft-quota.js" classify-and-defer "$file" 2>>"$LOG_FILE")"; [[ -n "$quota_resume" ]]; then
      # Rate-limit / quota (HTTP 429: hourly token budget, five-hour plan limit) -- a TEMPORARY capacity condition, not a review failure
      # (src/draft-quota.js). classify-and-defer already wrote task.deferUntil; the item stays in review/ and the existing per-tick
      # leftover-review pass skips it until then (no new timer or poll, ADR-0024). Deliberately NO reviewFailureCount increment, NO
      # infra-requeue round and NO block, so a quota window can never send the task to needs-clarification. This tick stops claiming.
      printf '[review-%s] review deferred on a rate limit until %s -- not counted as a failure; %s stays in review/\n' "$INSTANCE_ID" "$quota_resume" "$task_id" >&2
    elif plan_defer="$(printf '%s' "$review_result" | node -e '
        const qo = require(process.argv[1]);
        const {classifyPlanLimit} = require(process.argv[2]);
        const taskId = process.argv[3];
        const pipelineDir = process.argv[4];
        let text = "";
        try { text = require("fs").readFileSync(0, "utf8"); } catch (e) {}
        const c = classifyPlanLimit(text, Date.now());
        if (c.kind !== "QUOTA_WAIT") process.exit(0);
        const loc = qo.find(taskId, {pipelineDir, from: "review"});
        if (!loc) process.exit(0);
        const rec = loc.data;
        rec.history = rec.history || [];
        rec.history.push({ stage: "review-deferred", at: new Date().toISOString(), detail: "plan limit: review deferred until " + c.deferUntil + " -- not counted as a failure" });
        qo.update(taskId, { reviewDeferUntil: c.deferUntil, history: rec.history }, { pipelineDir, from: "review" });
        console.log(c.deferUntil);
      ' "${PACKAGE_SRC_DIR}/queue-owner.js" "${PACKAGE_SRC_DIR}/review-quota.js" "$task_id" "$QUEUE_DIR/.." 2>>"$LOG_FILE")"; [[ -n "$plan_defer" ]]; then
      # Ollama plan limit on a review call (HTTP 429 with error 'plan-limit' and a resetsAt) -- a TEMPORARY capacity condition (src/review-quota.js).
      # The deferral is persisted as reviewDeferUntil (ISO) plus one history entry; the item stays in review/. Deliberately NO reviewFailureCount
      # increment, NO infra-requeue round and NO block. No timer or poll is added here; the per-tick selection honours reviewDeferUntil.
      printf '[review-%s] review deferred on a plan limit until %s -- not counted as a failure; %s stays in review/\n' "$INSTANCE_ID" "$plan_defer" "$task_id" >&2
    else
      # Review call itself failed (unknown domain, Ollama unreachable, etc.) -- leave the
      # file in review/ rather than lose it; it's picked up again next tick. Matches
      # local-worker.sh's own "leave claimed work in place on an unhandled error" choice.
      printf '[review-%s] review call failed for %s: %s\n' "$INSTANCE_ID" "$task_id" "$review_result" >&2

      # 2026-08-23, Grimmethy: "build it" -- same gap local-worker.sh's own draft-call
      # path had before tonight's DRAFT_FAILURE_RETRY_LIMIT fix, just discovered live on
      # the review side: leaving a failed item in review/ forever (with no counter, no
      # bound) means a task whose review call genuinely never succeeds -- not just a
      # transient Ollama blip, but something pathological about THIS task's prompt --
      # retries every single tick, indefinitely, burning a real 3-vote majority attempt
      # each time with no eventual outcome and no visibility. The retry-in-place itself
      # is fine and stays (a transient Ollama timeout SHOULD just succeed on a later
      # tick) -- what was missing is a bound and an eventual give-up, mirroring the
      # draft-call fix's same infra-vs-not distinction and requeue-round budget.
      # 2026-12-08, FF-4/4a: migrated from inline fs.writeFileSync to queue-owner.update() -- the write is now atomic (writeJsonAtomic: tmp + rename) and the record's current location is resolved by scanning every queue folder, never trusted from a passed path.
      review_failure_count="$(node -e '
        const qo = require(process.argv[1]);
        const taskId = process.argv[2];
        const pipelineDir = process.argv[3];
        const loc = qo.find(taskId, {pipelineDir, from: "review"});
        if (!loc) { console.log(1); process.exit(0); }
        const rec = loc.data;
        rec.reviewFailureCount = (rec.reviewFailureCount || 0) + 1;
        qo.update(taskId, { reviewFailureCount: rec.reviewFailureCount }, { pipelineDir, from: "review" });
        console.log(rec.reviewFailureCount);
      ' "${PACKAGE_SRC_DIR}/queue-owner.js" "$task_id" "$QUEUE_DIR/..")"

      if [[ "${review_failure_count:-1}" -ge "${REVIEW_FAILURE_RETRY_LIMIT:-5}" ]]; then
        # 2026-12-08, FF-4/4a: migrated from inline fs.readFileSync/fs.writeFileSync to queue-owner.find/update() -- the write is now atomic (writeJsonAtomic: tmp + rename) and the record's current location is resolved by scanning every queue folder, never trusted from a passed path.
        action="$(node -e '
          const qo = require(process.argv[1]);
          const taskId = process.argv[2];
          const pipelineDir = process.argv[3];
          const reviewResult = process.argv[4];
          const failureCount = process.argv[5];
          const infraRequeueLimit = parseInt(process.argv[6], 10) || 3;
          // 2026-09-05, Grimmethy: kept in sync with local-worker.sh own identical copy --
          // a review call can hit the same model not pulled on this lane own Ollama host
          // 404 a draft call can (e.g. a review vote falling back to a cheap model tag),
          // so the pattern gap fixed there applies here too.
          const INFRA_FAILURE_PATTERN = /review-inconclusive|timed out|ECONNREFUSED|ETIMEDOUT|EPIPE|fetch failed|econnreset|socket hang up|bad gateway|service unavailable|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND|model \x27[^\x27]*\x27 not found|\b50[0-9]\b/i;
          const loc = qo.find(taskId, {pipelineDir, from: "review"});
          if (!loc) { console.log("block"); process.exit(0); }
          const o = loc.data;
          // 2026-08-26, Grimmethy: "we have one big problem that keeps repeating" -- same
          // fix as local-worker.sh own identical INFRA_FAILURE_PATTERN copy: a review
          // call whose process gets killed before writing ANY output produces
          // reviewResult === "", which can never match a regex, so it always fell through
          // to "genuinely failed" and permanently blocked regardless of how transient/
          // external the real cause was. Zero output is itself strong evidence of an
          // external kill/crash, not a content failure -- treated as infra-shaped here.
          const isInfra = INFRA_FAILURE_PATTERN.test(reviewResult || "") || !(reviewResult || "").trim();
          const infraRequeueCount = o.reviewInfraRequeueCount || 0;
          o.history = o.history || [];
          if (isInfra && infraRequeueCount < infraRequeueLimit) {
            o.reviewInfraRequeueCount = infraRequeueCount + 1;
            o.reviewFailureCount = 0;
            o.history.push({
              stage: "requeued",
              at: new Date().toISOString(),
              detail: `review call failed ${failureCount} times in a row on an apparent infra outage (most recent: ${reviewResult}) -- staying in review/ for another round (survived outage round ${o.reviewInfraRequeueCount}/${infraRequeueLimit}) instead of retrying forever unbounded`,
            });
            qo.update(taskId, { reviewInfraRequeueCount: o.reviewInfraRequeueCount, reviewFailureCount: 0, history: o.history }, { pipelineDir, from: "review" });
            console.log("continue");
          } else {
            const reason = isInfra
              ? `review call failed on an apparent infra outage that did not clear even after ${infraRequeueCount} requeue round(s) -- giving up rather than retrying forever (most recent: ${reviewResult})`
              : `review call failed ${failureCount} times in a row (most recent: ${reviewResult}) -- giving up rather than retrying every tick forever`;
            o.blockedStage = "review";
            o.blockedReason = reason;
            o.history.push({ stage: "blocked", at: new Date().toISOString(), detail: reason });
            qo.update(taskId, { blockedStage: "review", blockedReason: reason, history: o.history }, { pipelineDir, from: "review" });
            console.log("block");
          }
        ' "${PACKAGE_SRC_DIR}/queue-owner.js" "$task_id" "$QUEUE_DIR/.." "$review_result" "$review_failure_count" "${REVIEW_INFRA_REQUEUE_LIMIT:-3}")"

        if [[ "$action" == "block" ]]; then
          mkdir -p "${QUEUE_DIR}/blocked" >/dev/null 2>&1
          # FF-4/4a: queue-owner.move() replaces review-move.js here as well (quarantines on clash, never clobbers).
          move_out="$(node -e "const r=require(process.argv[1]).move(process.argv[2], 'blocked', {pipelineDir: process.argv[3], from: 'review'});process.stdout.write(r.moved?'moved':r.reason+(r.reason==='raced'?' (the target folder already holds this id, so the copy in review/ was removed)':r.quarantine?' (set aside at '+r.quarantine+')':''))" "${PACKAGE_SRC_DIR}/queue-owner.js" "$task_id" "$QUEUE_DIR/..")"
          if [[ "$move_out" == "moved" ]]; then
            printf '[review-%s] giving up on %s after %s failed review attempts -- moved to blocked/\n' "$INSTANCE_ID" "$task_id" "$review_failure_count" >&2
          else
            printf '[review-%s] giving up on %s after %s failed review attempts -- NOT moved to blocked, the copy stays in review/: %s\n' "$INSTANCE_ID" "$task_id" "$review_failure_count" "$move_out" >&2
          fi
        fi
        # action == "continue": stays in review/, counter reset -- next tick's normal
        # retry-in-place already picks it up again, nothing more to do here.
      fi
    fi
    write_heartbeat_file "$INSTANCE_ID" "idle" "${LOCAL_MODEL:-}" "" "" "$STARTED_AT"
    did_work=true
    if "$ONCE" || "$UNDER_PRESSURE"; then break; fi   # under tight pressure: one premium item per tick. A borrowed tick reviews ONE item, then the reviewer re-checks its home review/ before borrowing again
  done
  release_current_claim                                                         # the last item of this tick is done too

  # Idle-only backoff: only pay the full poll interval when this tick genuinely found
  # nothing to review. Previously slept the full ORC_TICK_SECS (30s) unconditionally at the
  # end of EVERY tick regardless of whether more items were sitting right there waiting --
  # same utilization problem local-worker.sh's claim loop had (confirmed live 2026-08-15:
  # under 50% uptime on a real backlog whose individual reviews finish well under 30s).
  # A borrowed tick reports to the daemon that ran it and ends; otherwise an idle reviewer works another suite project now.
  if "$ONCE"; then
    # Empty home review/ on a --once tick: borrow the same way the daemon does (critical first, then premium, then the pool walk). A borrowed child
    # runs with AGENT_MANAGER_BORROWED_TICK=true and never borrows again, so a chain of projects cannot form.
    if ! "$did_work" && [[ "${AGENT_MANAGER_BORROWED_TICK:-}" != "true" ]]; then
      borrow_critical_review_from_projects || true
      if ! "$did_work"; then borrow_premium_review_from_projects || true; fi
      if ! "$did_work"; then borrow_review_from_pool; fi
    fi
    if "$did_work"; then exit 10; fi
    exit 0
  fi
  if ! "$did_work"; then borrow_review_from_pool; fi

  if "$did_work"; then
    if [[ "$LAST_WAKE" == "timeout" ]]; then
      WAKE_RECONCILE_HITS=$((WAKE_RECONCILE_HITS + 1))
      printf '[review-%s] wake reconcile: found work after a TIMEOUT wake (hit %s) -- a queue change was not announced in a watched directory.\n' "$INSTANCE_ID" "$WAKE_RECONCILE_HITS" >&2
    fi
    LAST_WAKE=""
    sleep 1
  else
    # Wait N seconds before next scan pass. THIS WAS PREVIOUSLY PLACED AFTER THE LOOP'S
    # CLOSING `done` (dead code, unreachable) -- the loop never paused between ticks and spun
    # at ~100% CPU continuously instead. Moved inside the loop body where it actually runs.
    wait_for_queue_change review "$QUEUE_DIR"      # ADR-0024 S3: wake when an item is ADDED to queue/review of this or any registered project, else after the fallback
  fi
done                                                                              # top-level infinite while-loop terminator — same structure each daemon script follows (infinite polling until SIGTERM / SIGINT interrupts) so all four loops behave consistently when user wants to stop them all at once via launch.sh.
