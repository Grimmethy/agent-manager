#!/usr/bin/env bash
# Bash port of src/agent-manager-common.ps1 -- shared helpers sourced by local-worker.sh,
# review-runner.sh, and queue-watcher.sh (apply-task.sh intentionally does not use this --
# see its own header). A bug fix here applies everywhere at once instead of needing to be
# found and reapplied in each daemon separately, same reasoning the .ps1 version documents.
#
# Requires the caller to have already set PACKAGE_SRC_DIR, PIPELINE_DIR, TEMP_DIR, and
# INSTANCES_DIR before sourcing this file -- these functions read those from the caller's
# environment by design, exactly as the PS functions read them from the caller's scope.
# This file only defines functions; it has no side effects of its own when sourced.

# Best-effort DB mirror -- a CONSUMER-owned script (agent-task-db.js), not part of this
# package, living in the consumer's own pipeline dir. The filesystem queue is the working
# state; a DB row is only a durable record a dashboard might read -- a missing script or a
# DB failure must NEVER block or crash the queue loop, hence swallowing all errors here.
invoke_task_db() {
  local event="$1" task_path="$2" extra_json="${3:-}"
  local db_script="${PIPELINE_DIR}/agent-task-db.js"
  [[ -f "$db_script" ]] || return 0
  if [[ -n "$extra_json" ]]; then
    node "$db_script" "$event" "$task_path" "$extra_json" >/dev/null 2>&1 \
      || printf '[common] task-db %s exited non-zero (non-fatal)\n' "$event" >&2
  else
    node "$db_script" "$event" "$task_path" >/dev/null 2>&1 \
      || printf '[common] task-db %s exited non-zero (non-fatal)\n' "$event" >&2
  fi
  return 0
}

# Per-model-call stats DB (model-stats.db) -- ships with this package, unlike
# agent-task-db.js above, so not gated behind a file-exists check. Still non-fatal: a stats
# write must never block the queue loop. $payload_json is a JSON object as a string; written
# to a temp file since model-stats-db.js takes a file path argument, not stdin.
invoke_model_stats_db() {
  local event="$1" payload_json="$2"
  local payload_path
  payload_path="$(mktemp "${TEMP_DIR}/modelstats-XXXXXX.json")"
  printf '%s' "$payload_json" > "$payload_path"
  node "${PACKAGE_SRC_DIR}/model-stats-db.js" "$event" "$payload_path" >/dev/null 2>&1 \
    || printf '[common] model-stats-db %s exited non-zero (non-fatal)\n' "$event" >&2
  rm -f "$payload_path"
  return 0
}

# Reads this instance's model override from dashboard-settings.json's
# workerModelOverrides map -- the Workers tab dropdown (app.py's
# api_set_worker_model) writes there, same file claudeDefaultModel/
# claudeDefaultEffort already live in for the same "takes effect without a
# pipeline restart" reason. Called once per tick (not just at daemon startup)
# by local-worker.sh/review-runner.sh so a dashboard change reaches a running
# worker within one tick. Prints nothing (not even a newline) when unset --
# callers treat empty output as "use the agent-manager.env default".
get_model_override() {
  local instance_id="$1"
  local settings_path="${PACKAGE_SRC_DIR}/../dashboard-settings.json"
  [[ -f "$settings_path" ]] || return 0
  node -e '
    try {
      const fs = require("fs");
      const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const v = (d.workerModelOverrides || {})[process.argv[2]];
      if (v) process.stdout.write(String(v));
    } catch (e) {}
  ' "$settings_path" "$instance_id"
}

# The model this process was LAUNCHED with, remembered across ticks and inherited by the --once children a daemon spawns (they see the daemon's
# exported LOCAL_MODEL, which may by then be a dashboard override, so LOCAL_MODEL itself cannot be the base). Set once, from whatever LOCAL_MODEL is at
# the first call; `-` (not `:-`) keeps a value that is set but empty. 2026-10-27: clearing a worker-model override left the lane on the overridden
# model because nothing remembered the launch value to go back to (a failed ornith:35b trial kept requesting a model that took ~8 min to load).
capture_base_local_model() {
  export AGENT_MANAGER_BASE_LOCAL_MODEL="${AGENT_MANAGER_BASE_LOCAL_MODEL-${LOCAL_MODEL:-}}"
}

# The model this instance should use THIS tick: its dashboard override when one is set (a legacy "ollama:" prefix is tolerated), else the launch-time
# model. A "claude:" override is a Claude lane choice, not a local model, so the local model stays the launch one. Prints the name (nothing when both
# are empty); callers assign it to LOCAL_MODEL so that REMOVING an override puts the lane back instead of leaving the last override in place.
effective_local_model() {
  local override
  override="$(get_model_override "$1")"
  case "$override" in
    ollama:*) printf '%s' "${override#ollama:}" ;;
    claude:*|'') printf '%s' "${AGENT_MANAGER_BASE_LOCAL_MODEL-}" ;;
    *) printf '%s' "$override" ;;
  esac
}

# gpu_broker_url -> prints the base URL of the service that answers POST /api/gpu/yield (no trailing slash). First non-empty wins:
# AGENT_MANAGER_GPU_BROKER_URL, AGENT_MANAGER_PROMPTFORGE_URL, PROMPTFORGE_URL, then http://localhost:7430 (PromptForge's own default).
# Shell twin of gpuBrokerUrl() in src/gpu-guard.js; scripts/gpu-broker-url.test.js pins that the two agree. Used by scripts/launch.sh.
gpu_broker_url() {
  local url="${AGENT_MANAGER_GPU_BROKER_URL:-${AGENT_MANAGER_PROMPTFORGE_URL:-${PROMPTFORGE_URL:-http://localhost:7430}}}"
  printf '%s\n' "${url%/}"
}

# ollama_endpoint_reachable [endpoint_url] -> exit 0 if the Ollama endpoint answers HTTP at all within a few seconds (any status code), 1 if the
# connection is refused, times out or the host is unreachable. A lane worker asks this once per tick (local-worker.sh) BEFORE it claims or resumes
# anything: with the endpoint down every draft fails the same way, burns the task's retry rounds and parks it in blocked/ (2026-10-23: grimm hard-reset,
# its Ollama stayed down for 12 h, 540 failed ticks, six tasks parked). Seconds: AGENT_MANAGER_ENDPOINT_PROBE_TIMEOUT_S (default 3).
# An endpoint that answers is also asked about its token budget (src/gateway-budget.js, the cloud-providers gateway's /meter): exit 1 when that budget is
# spent, so a cloud lane waits for the reset instead of failing a draft per tick (455 of them in the lane's log). It fails open: no /meter, no node, any
# other answer is "reachable". AGENT_MANAGER_BUDGET_PROBE=off turns that part off.
ollama_endpoint_reachable() {
  local url="${1:-http://localhost:11434}" code
  code="$(curl -s -m "${AGENT_MANAGER_ENDPOINT_PROBE_TIMEOUT_S:-3}" -o /dev/null -w '%{http_code}' "${url%/}/api/version" 2>/dev/null)" || true
  [[ -n "$code" && "$code" != "000" ]] || return 1
  [[ "${AGENT_MANAGER_BUDGET_PROBE:-on}" != "off" ]] || return 0
  local budget_js budget_rc=0
  budget_js="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../src/gateway-budget.js"
  [[ -f "$budget_js" ]] || return 0
  node "$budget_js" check "$url" >/dev/null 2>&1 || budget_rc=$?
  [[ "$budget_rc" -ne 3 ]]
}

# ComfyUI GPU lease (2026-08-30, Grimmethy: "If I run a generation, prompt forge should
# set up the comfui if it's down" + "make sure the eviction only happens if there isn't
# enough space to run both" + "It needs to go both ways"). PromptForge writes this file
# ONLY when starting ComfyUI would collide with the resident local model on a single GPU;
# while it's held (fresh), the local-model lanes here yield their tick and gpu-guard.js
# leaves ComfyUI alone. Absent / stale / stomped -> this echoes nothing and the pipeline
# behaves exactly as before (multi-GPU and plenty-of-headroom are the common case).
#
# Held = file exists AND refreshedAt within AGENT_MANAGER_COMFY_LEASE_TTL_S (90) AND
# acquiredAt within AGENT_MANAGER_COMFY_LEASE_MAX_S (900). The MAX_S ceiling means a
# stuck/runaway generation can never starve this pipeline indefinitely. Fails open --
# any parse error / missing file -> not held.
#
# comfyui_lease_held [endpoint_url] -> exit 0 if held, 1 otherwise.
#
# Endpoint-scoped leases (2026-10-18): a lease may carry an `endpoints` array of Ollama URLs (a plugin reserving ONE card, e.g. a KaggleForge eval on the
# P40). Given an endpoint_url, a scoped lease counts as held only when it lists that endpoint; an unscoped lease (no `endpoints`, PromptForge's) is held
# for every endpoint. Called with no argument it keeps the old meaning (any fresh lease = held). The rule lives once, in src/gpu-guard.js leaseHeldFor.
# worker_switched_off <instance_id> -> exit 0 when the operator switched this worker off (Workers tab toggle; src/worker-switch.js, marker files in a global state
# directory), 1 otherwise. The rule lives once, in worker-switch.js, which the dashboard also uses. Any failure of node counts as NOT switched off: a broken
# switch must never stall the pipeline.
worker_switched_off() {
  local id="${1:-}"
  [[ -n "$id" ]] || return 1
  local switch_js
  switch_js="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../src/worker-switch.js"
  [[ -f "$switch_js" ]] || return 1
  node "$switch_js" is-disabled "$id" 2>/dev/null
}

# worker_switch_message <instance_id> -> prints WHY the worker is off: the node/global pause marker's own reason and start time, or the Workers tab text for a per-worker
# marker (src/worker-switch-message.js). Any failure prints the Workers tab text, so the log line is never empty.
worker_switch_message() {
  local id="${1:-}" msg_js msg=""
  msg_js="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../src/worker-switch-message.js"
  [[ -f "$msg_js" ]] && msg="$(node "$msg_js" "$id" 2>/dev/null)"
  [[ -n "$msg" ]] || msg='switched off by the operator (Workers tab) -- claiming nothing until it is switched back on.'
  printf '%s' "$msg"
}

# cloud_take_review <instance_id> -> exit 0 when this cloud worker just reviewed one waiting item (the caller then ends the tick), 1 when it did not and should go on to
# draft. Owner rule (cloud-agent-pool): cloud agents review before they draft, and when every waiting review is already claimed the agent takes a draft. Only a worker-cloud /
# worker-cloudN instance reviews, and not when its lane says reviews:false (LANE_RULES_CLOUD_REVIEWS, kept fresh by reload_lane_rules; unset counts as true). No spawn at all
# when queue/review/ holds no .json file; otherwise `node src/review-unclaimed.js` asks whether some item has no live claim. If one does, run ONE review as
# `review-runner.sh reviewer-<gpu> --once` under this worker's own env (OLLAMA_URL = the lane's gateway, LOCAL_MODEL = its model): --once reviews one item and exits 10 when it
# did, 0 when it found nothing; the runner's per-item claim already keeps two workers off one item. AGENT_MANAGER_CLOUD_REVIEW_RUNNER overrides the runner path (tests).
# No timer or loop here: the caller's tick is the trigger.
# cloud_settle_pin <instance_id> -> a cloud lane that has a pin record asks src/pinned-lane-cli.js to settle it: when the pinned task has left the lane the lane is switched
# off and its gateway stopped within one tick, instead of waiting for the watchdog tick (which can run long). Only a worker-cloud / worker-cloudN instance WITH a record
# spawns node; every other tick is one file test. A failure is ignored: the watchdog settles too.
cloud_settle_pin() {
  local id="${1:-}"
  [[ "$id" =~ ^worker-[a-z0-9]+$ ]] || return 0
  [[ -f "${AGENT_MANAGER_PINNED_LANES_DIR:-${HOME}/.local/state/agent-manager/pinned-lanes}/${id}.json" ]] || return 0
  local here out rc
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if out="$(node "${here}/../src/pinned-lane-cli.js" settle 2>&1)"; then
    return 0
  fi
  rc=$?
  printf 'pin settle failed for %s: %s; lane left on, retrying next tick\n' "$id" "$out" >&2
  return 0
}

# lane_take_review <instance_id> -> the same one-item review as cloud_take_review, for a NON-cloud worker lane, only when AGENT_MANAGER_LANE_DOES_REVIEW is exactly 'true'
# (merge reviewers into workers, FF-2/2a: a lane does a review as one of its tasks, through the claim-safe `review-runner.sh reviewer-<gpu> --once`, the same code path and
# vote output as today's reviewer daemon). Exit 0 when it reviewed an item (the caller ends the tick), 1 when it did nothing. With the switch off, for a cloud lane (it has its
# own cloud_take_review) or for any id that is not a worker-<gpu> lane it returns 1 at once and spawns nothing. AGENT_MANAGER_LANE_REVIEW_RUNNER overrides the runner (tests).
# No timer or loop here: the caller's tick is the trigger.
lane_take_review() {
  local id="${1:-}"
  [[ "${AGENT_MANAGER_LANE_DOES_REVIEW:-}" == "true" && "${LOCAL_WORKER_PIN_ONLY:-}" != 1 ]] || return 1   # a pin-only tick does its one task, never a review
  # A script lane (provider 'script', src/lanes.js sets AGENT_MANAGER_LANE_PROVIDER=script) never reviews: its OLLAMA_URL is the service its script talks to
  # (GPU broker, dashboard), not a model server, so every vote failed 'Ollama HTTP 404' and blocked the task (2026-12-19, worker-tuner / worker-uiconf).
  # cloud_take_review needs no such guard: its id test only admits worker-cloud / worker-cloudN.
  [[ "${AGENT_MANAGER_LANE_PROVIDER:-}" != "script" ]] || return 1
  [[ "$id" =~ ^worker-[a-z0-9]+$ ]] || return 1
  [[ ! "$id" =~ ^worker-cloud[0-9]*$ ]] || return 1
  compgen -G "${QUEUE_DIR:-${PIPELINE_DIR:-}/queue}/review/*.json" >/dev/null || return 1
  local here
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  node "${here}/../src/review-unclaimed.js" "${PIPELINE_DIR:-}" "${INSTANCES_DIR:-}" >/dev/null 2>&1 || return 1
  local runner="${AGENT_MANAGER_LANE_REVIEW_RUNNER:-${here}/review-runner.sh}"
  write_heartbeat_file "$id" "working" "${HEARTBEAT_MODEL:-}" "" "review" "${STARTED_AT:-}"
  local rc=0
  bash "$runner" "reviewer-${id#worker-}" --once || rc=$?
  [[ $rc -eq 10 ]]
}

# node_review_tick <instance_id> -> always 0. On a node with AGENT_MANAGER_NODE_REVIEWS shadow or on, handles the drafts waiting in queue/node-review/ (src/node-review-run.js):
# a cloud lane that may review (the same lane rule as cloud_take_review) reviews one; any other lane only moves them on unreviewed while no such cloud lane is alive.
# A tick that exists for one task (dispatch child, pin-only, or a lane with a pin record) leaves them alone. The heartbeat is written before the review; the review's own time
# limit is under the watchdog's zombie threshold. No spawn when nothing waits. No timer: the caller's tick is the trigger.
node_review_tick() {
  local id="${1:-}" mode="--hand-on"
  case "${AGENT_MANAGER_NODE_REVIEWS:-}" in shadow|on) ;; *) return 0 ;; esac
  [[ -z "${AGENT_MANAGER_DISPATCH_TASK_ID:-}" && "${LOCAL_WORKER_PIN_ONLY:-}" != 1 ]] || return 0
  [[ ! -f "${AGENT_MANAGER_PINNED_LANES_DIR:-${HOME}/.local/state/agent-manager/pinned-lanes}/${id}.json" ]] || return 0
  compgen -G "${QUEUE_DIR:-${PIPELINE_DIR:-}/queue}/node-review/*.json" >/dev/null || return 0
  if [[ "$id" =~ ^worker-cloud[0-9]*$ && "${LANE_RULES_CLOUD_REVIEWS:-true}" != "false" ]]; then
    mode=""
    write_heartbeat_file "$id" "working" "${HEARTBEAT_MODEL:-}" "" "review" "${STARTED_AT:-}"
  fi
  node "${PACKAGE_SRC_DIR}/node-review-run.js" "${PIPELINE_DIR:-}" ${mode:+"$mode"} 2>>"${LOG_FILE:-/dev/null}" || true
  return 0
}

# cloud_take_critical_review <instance_id> -> exit 0 when this free cloud lane just reviewed an unclaimed CRITICAL item waiting in ANOTHER registered project (src/critical-review-pick.js;
# critical = the critical list's task, feature piece or chain step), run as review-runner.sh reviewer-<gpu> --once in that project's env the way review-runner.sh borrows. 1 otherwise.
# No node spawn at all when there is no critical list file. No timer: the caller's tick is the trigger.
cloud_take_critical_review() {
  local id="${1:-}" here state_dir pick pipe name
  state_dir="${AGENT_MANAGER_CRITICAL_STATE_DIR:-${AGENT_MANAGER_INSTANCES_DIR:-${PIPELINE_DIR:-}/instances}}"
  [[ -f "${state_dir}/critical-state.json" ]] || return 1
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  pick="$(node "${here}/../src/critical-review-pick.js" "${PIPELINE_DIR:-}" "${INSTANCES_DIR:-}" 2>/dev/null)" || return 1
  [[ "$pick" == *$'\t'* ]] || return 1
  pipe="${pick%%$'\t'*}"; name="${pick#*$'\t'}"
  local env_args=()
  mapfile -t env_args < <(node "${here}/../src/pool-projects.js" --env-args "$pipe" "${INSTANCES_DIR:-${PIPELINE_DIR:-}/instances}" 2>/dev/null)
  (( ${#env_args[@]} > 0 )) || return 1
  # Make it the oldest item of that project so the runner picks it first.
  touch -d '@1' "${pipe}/queue/review/${name}" 2>/dev/null || true
  local runner="${AGENT_MANAGER_CLOUD_REVIEW_RUNNER:-${here}/review-runner.sh}"
  write_heartbeat_file "$id" "working" "${HEARTBEAT_MODEL:-}" "" "review" "${STARTED_AT:-}"
  local rc=0
  env "${env_args[@]}" bash "$runner" "reviewer-${id#worker-}" --once || rc=$?
  [[ $rc -eq 10 ]]
}

# cloud_take_premium_review <instance_id> -> exit 0 when this free cloud lane just reviewed the oldest unclaimed PREMIUM review (premiumPriority === true) waiting in ANOTHER
# registered project (src/critical-review-pick.js --premium), run as review-runner.sh reviewer-<gpu> --once in that project's env, premium tasks only. 1 otherwise.
# Kill switch AGENT_MANAGER_PREMIUM_REACH=false. No timer: the caller's tick is the trigger.
cloud_take_premium_review() {
  local id="${1:-}" here pick pipe name runner rc=0
  [[ "${AGENT_MANAGER_PREMIUM_REACH:-true}" != "false" ]] || return 1
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  pick="$(node "${here}/../src/critical-review-pick.js" "${PIPELINE_DIR:-}" "${INSTANCES_DIR:-}" --premium 2>/dev/null)" || return 1
  [[ "$pick" == *$'\t'* ]] || return 1
  pipe="${pick%%$'\t'*}"; name="${pick#*$'\t'}"
  [[ "$pipe" != "${PIPELINE_DIR:-}" ]] || return 1
  local env_args=()
  mapfile -t env_args < <(node "${here}/../src/pool-projects.js" --env-args "$pipe" "${INSTANCES_DIR:-${PIPELINE_DIR:-}/instances}" 2>/dev/null)
  (( ${#env_args[@]} > 0 )) || return 1
  # Make it the oldest item of that project so the runner picks it first.
  touch -d '@1' "${pipe}/queue/review/${name}" 2>/dev/null || true
  runner="${AGENT_MANAGER_CLOUD_REVIEW_RUNNER:-${here}/review-runner.sh}"
  write_heartbeat_file "$id" "working" "${HEARTBEAT_MODEL:-}" "" "review" "${STARTED_AT:-}"
  printf '[worker-%s] home has no review -- borrowing a PREMIUM review from %s\n' "${id}" "$pipe"
  env "${env_args[@]}" AGENT_MANAGER_PREMIUM_ONLY_TICK=true AGENT_MANAGER_BORROWED_TICK=true bash "$runner" "reviewer-${id#worker-}" --once || rc=$?
  [[ $rc -eq 10 ]]
}

cloud_take_review() {
  local id="${1:-}"
  [[ "$id" =~ ^worker-cloud[0-9]*$ ]] || return 1
  [[ "${LANE_RULES_CLOUD_REVIEWS:-true}" != "false" ]] || return 1
  # Critical first, from any project (a lane with a pin record does only its pinned task, so it skips this).
  if [[ ! -f "${AGENT_MANAGER_PINNED_LANES_DIR:-${HOME}/.local/state/agent-manager/pinned-lanes}/${id}.json" ]] && cloud_take_critical_review "$id"; then
    return 0
  fi
  # A lane switched on for ONE pinned task (src/pinned-lane.js, pin record in the pinned-lanes dir) does that task only: it must not spend the lane on reviews first.
  # Exception: a pin whose kind is 'review' (src/pinned-lane.js writes kind='review' when pinning from queue/review/) IS a review pin: the lane claims and reviews exactly that item before any other review, even when AGENT_MANAGER_LANE_DOES_REVIEW is unset. Drafting pins (kind unset or 'drafting') still skip.
  local pin_file="${AGENT_MANAGER_PINNED_LANES_DIR:-${HOME}/.local/state/agent-manager/pinned-lanes}/${id}.json"
  if [[ -f "$pin_file" ]]; then
    local pin_kind pinned_task_id
    pin_kind="$(node -e "const p=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(p.kind||'');" "$pin_file" 2>/dev/null)" || pin_kind=""
    if [[ "$pin_kind" == "review" ]]; then
      pinned_task_id="$(node -e "const p=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(p.taskId||'');" "$pin_file" 2>/dev/null)" || pinned_task_id=""
      if [[ -n "$pinned_task_id" && -f "${QUEUE_DIR:-${PIPELINE_DIR:-}/queue}/review/${pinned_task_id}.json" ]]; then
        # Make the pinned item the oldest so the runner picks it first: "claim and review exactly that item before any other review".
        touch -t "$(date -r "$pin_file" +%Y%m%d%H%M.%S 2>/dev/null || date +%Y%m%d%H%M.%S)" "${QUEUE_DIR:-${PIPELINE_DIR:-}/queue}/review/${pinned_task_id}.json" 2>/dev/null || true
      else
        return 1
      fi
    else
      return 1
    fi
  fi
  # Try home review first. If home has no unclaimed reviews, fall through to premium borrow.
  local here runner
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if compgen -G "${QUEUE_DIR:-${PIPELINE_DIR:-}/queue}/review/*.json" >/dev/null && node "${here}/../src/review-unclaimed.js" "${PIPELINE_DIR:-}" "${INSTANCES_DIR:-}" >/dev/null 2>&1; then
    write_heartbeat_file "$id" "working" "${HEARTBEAT_MODEL:-}" "" "review" "${STARTED_AT:-}"
    local rc=0
    bash "$runner" "reviewer-${id#worker-}" --once || rc=$?
    [[ $rc -eq 10 ]]
    return
  fi
  # No home review is unclaimed: a cloud lane with no pin record borrows the oldest unclaimed PREMIUM review of another project (cloud_take_premium_review).
  [[ ! -f "$pin_file" ]] || return 1
  cloud_take_premium_review "$id"
}

# cloud_dial_off <instance_id> -> exit 0 when the cloud-agent dial (src/cloud-dial.js, cloud-dial.json) turns this cloud lane off, 1 otherwise. Only a worker-cloud /
# worker-cloudN instance is ever asked; every other worker returns 1 at once. With no dial file (today's state) it returns 1 without spawning node. With a file it asks
# `node src/cloud-dial.js is-off <id>` only when the dial file or lanes.json is newer than a per-instance stamp, and otherwise reuses the last answer (CLOUD_DIAL_LAST), so
# a steady dial costs no spawn per tick. Any node failure counts as NOT off (a broken dial must never stall the swarm). No timer or loop: the caller's tick is the trigger.
# A PINNED lane runs past the dial (the pin feature, src/pinned-lane.js, switches a lane on for one task, and the node lane feeder pins stamped tasks to node lanes): when the
# lane has a pin record and `node src/cloud-dial.js is-off-unless-pinned <id>` answers 2 (off, but its pin is waiting or working), the lane is NOT turned off this tick. While a pin
# record exists the cached answer is ignored (a pin made after an 'off' was cached must not be hidden) and the last answer is cleared when the lane runs on a pin, so the first tick
# after the pin is settled asks the dial again. A lane with no pin record behaves exactly as before.
cloud_dial_off() {
  local id="${1:-}"
  [[ "$id" =~ ^worker-cloud[0-9]*$ ]] || return 1
  local here dial lanes stamp
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  dial="${AGENT_MANAGER_CLOUD_DIAL_PATH:-${HOME}/.local/state/agent-manager/cloud-dial.json}"
  lanes="${AGENT_MANAGER_LANES_PATH:-${here}/../lanes.json}"
  stamp="${CLOUD_DIAL_STAMP:-${TEMP_DIR:-/tmp}/cloud-dial-${id}.stamp}"
  local pinfile="${AGENT_MANAGER_PINNED_LANES_DIR:-${HOME}/.local/state/agent-manager/pinned-lanes}/${id}.json"
  if [[ ! -f "$dial" ]]; then CLOUD_DIAL_LAST=""; return 1; fi
  if [[ ! -f "$pinfile" && -n "${CLOUD_DIAL_LAST:-}" && ! "$dial" -nt "$stamp" && ! "$lanes" -nt "$stamp" ]]; then
    [[ "$CLOUD_DIAL_LAST" == "off" ]]; return
  fi
  touch "$stamp" 2>/dev/null || true
  if node "${here}/../src/cloud-dial.js" is-off "$id" >/dev/null 2>&1; then
    if [[ -f "$pinfile" ]]; then
      local pin_rc=0
      node "${here}/../src/cloud-dial.js" is-off-unless-pinned "$id" >/dev/null 2>&1 || pin_rc=$?
      if (( pin_rc == 2 )); then CLOUD_DIAL_LAST=""; return 1; fi
    fi
    CLOUD_DIAL_LAST="off"; return 0
  fi
  CLOUD_DIAL_LAST="on"; return 1
}

# cloud_plan_limited <gateway_url> -> exit 0 when that cloud-providers gateway is at its plan limit, 1 otherwise. `node src/cloud-plan-limit.js is-limited <url>` asks (it probes
# <url>/health, and answers not-limited without any HTTP call for a url that is not an enabled cloud lane's endpoint). On exit 0 the CLI's one line (the resetsAt, or 'until unknown')
# is left in CLOUD_PLAN_LIMIT_NOTE for the caller's log. An empty url, a missing node, a node failure or anything unclear counts as NOT limited (a broken probe must never stall the
# swarm). No timer or loop: the caller's tick is the trigger.
cloud_plan_limited() {
  local url="${1:-}" here out
  CLOUD_PLAN_LIMIT_NOTE=""
  [[ -n "$url" ]] || return 1
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if out="$(node "${here}/../src/cloud-plan-limit.js" is-limited "$url" 2>/dev/null)"; then CLOUD_PLAN_LIMIT_NOTE="$out"; return 0; fi
  return 1
}

comfyui_lease_held() {
  local endpoint="${1:-}"
  local lease_path="${AGENT_MANAGER_COMFY_LEASE_PATH:-${HOME}/.local/state/agent-manager/comfyui-lease.json}"
  [[ -f "$lease_path" ]] || return 1
  if [[ -n "$endpoint" ]]; then
    local guard_js
    guard_js="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../src/gpu-guard.js"
    if [[ -f "$guard_js" ]]; then
      node -e '
        try {
          const g = require(process.argv[1]);
          process.exit(g.leaseHeldFor(process.argv[2], process.argv[3]) ? 0 : 1);
        } catch (e) { process.exit(1); }
      ' "$guard_js" "$endpoint" "$lease_path"
      return $?
    fi
  fi
  local ttl="${AGENT_MANAGER_COMFY_LEASE_TTL_S:-90}"
  local max_s="${AGENT_MANAGER_COMFY_LEASE_MAX_S:-900}"
  local verdict
  verdict="$(node -e '
    try {
      const fs = require("fs");
      const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const ttl = Number(process.argv[2]) * 1000;
      const maxS = Number(process.argv[3]) * 1000;
      const now = Date.now();
      const refreshed = Date.parse(d.refreshedAt);
      const acquired = Date.parse(d.acquiredAt);
      if (!Number.isFinite(refreshed) || !Number.isFinite(acquired)) process.exit(0);
      if (now - refreshed <= ttl && now - acquired <= maxS) process.stdout.write("held");
    } catch (e) {}
  ' "$lease_path" "$ttl" "$max_s")"
  [[ "$verdict" == "held" ]]
}

# A lane yielding to a GPU session (a Forge job, a tuning session) says so in its heartbeat instead of looking idle or stuck, and warms the model
# up again when the session ends. The lease being held is the pause (comfyui_lease_held above, one tick at a time); these two helpers add the
# visible state and the resume. The session evicted the pipeline's model from the card, so the first call after it would pay a full cold load
# (ornith:35b measured 350-490 s from the HDD) against a 240-300 s call timeout and be counted as a failure. Warming first, with a long timeout
# and a heartbeat every few seconds, takes that cost where it cannot fail a task. `warming` and `paused` are not `idle`, so lane-health.js (which
# probes only idle lanes) leaves the lane alone during both.
#   lane_note_gpu_pause <instance_id> <model> <started_at>   call in the yield branch
#   lane_warm_after_pause <instance_id> <model> <started_at> call once the lease is clear; a no-op unless this process was paused
lane_note_gpu_pause() {
  LANE_WAS_PAUSED=true
  write_heartbeat_file "$1" "paused" "${2:-}" "" "gpu-session" "${3:-}"
}

lane_warm_after_pause() {
  [[ "${LANE_WAS_PAUSED:-false}" == "true" ]] || return 0
  LANE_WAS_PAUSED=false
  local id="$1" model="${2:-}" started_at="${3:-}"
  [[ -n "$model" ]] || return 0
  local timeout_s="${AGENT_MANAGER_WARMUP_TIMEOUT_S:-900}" beat_s="${AGENT_MANAGER_WARMUP_BEAT_S:-20}"
  local url="${OLLAMA_URL:-http://localhost:11434}"
  local capacity_js
  capacity_js="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../src/gpu-capacity.js"
  local payload
  payload="$(node -e '
    const { PINNED_NUM_CTX } = require(process.argv[2]);
    const ctx = Number(process.env.AGENT_MANAGER_LANE_NUM_CTX) || PINNED_NUM_CTX;
    console.log(JSON.stringify({ model: process.argv[1], prompt: "hi", stream: false, keep_alive: -1, options: { num_ctx: ctx } }));
  ' "$model" "$capacity_js" 2>/dev/null)" || payload=""
  [[ -n "$payload" ]] || return 0
  printf '[%s] GPU session over -- warming %s before claiming anything (up to %ss)\n' "$id" "$model" "$timeout_s" >&2
  write_heartbeat_file "$id" "warming" "$model" "" "model-warmup" "$started_at"
  curl -s -m "$timeout_s" "${url}/api/generate" -d "$payload" -o /dev/null &
  local curl_pid=$! waited=0
  while kill -0 "$curl_pid" 2>/dev/null; do
    sleep 1
    waited=$((waited + 1))
    if (( waited % beat_s == 0 )); then write_heartbeat_file "$id" "warming" "$model" "" "model-warmup" "$started_at"; fi
  done
  wait "$curl_pid" 2>/dev/null || true
  printf '[%s] warm-up finished after %ss\n' "$id" "$waited" >&2
  return 0
}


# Host-RAM headroom (2026-10-12 freeze: RAM + all swap exhausted by ComfyUI + the P40 VM +
# Ollama's runner, kernel thrashed until power-cycled; 2026-11-01: the same shape, found by disk stall rather than
# by MemAvailable). Primary signal since 2026-11-02: the gpu-broker's classifier writes ok|tight|critical to
# /dev/shm/agent-manager-mem-pressure.json on every kernel pressure event (and on its slow reconcile), so a lane reads one tiny file here
# instead of launching `node mem-guard.js` on every tick. Fallback, exactly as before: when the marker is missing, unreadable, malformed or
# older than AGENT_MANAGER_MEM_MARKER_MAX_AGE_S (default 330 s = the broker's 300 s reconcile + slack; the broker rewrites it at least that
# often, so 120 s would make a healthy idle marker look stale), run mem-guard.js (MemAvailable / SwapFree, asks ComfyUI to unload, exit 3
# only when pressure remains). AGENT_MANAGER_MEM_MARKER=off ignores the marker. Any other outcome fails open.
# mem_marker_state -> prints ok|tight|critical and returns 0 when the marker is fresh and valid, returns 1 otherwise.
mem_marker_state() {
  [[ "${AGENT_MANAGER_MEM_MARKER:-on}" == "off" ]] && return 1
  local f="${AGENT_MANAGER_MEM_PRESSURE_MARKER:-/dev/shm/agent-manager-mem-pressure.json}"
  local max="${AGENT_MANAGER_MEM_MARKER_MAX_AGE_S:-330}"
  [[ "$max" =~ ^[0-9]+$ ]] || max=330
  local mtime now age state
  mtime="$(stat -c %Y "$f" 2>/dev/null)" || return 1
  now="${AGENT_MANAGER_MEM_MARKER_NOW:-$(date +%s)}"      # the override is a test seam: it fixes "now" so the age boundary can be tested exactly
  age=$(( now - mtime ))
  (( age >= 0 && age <= max )) || return 1
  state="$(sed -n 's/.*"state": *"\(ok\|tight\|critical\)".*/\1/p' "$f" 2>/dev/null | head -n 1)"
  [[ -n "$state" ]] || return 1
  printf '%s\n' "$state"
}

# sweep_gate_skips <project <pipelineDir> | global-redo> -> exit 0 only when src/sweep-gate.js answers exactly `skip` (nothing the sweep reads has changed). Any other answer, a crash or a
# missing script means run: the gate fails open, exactly as before it existed (ADR-0024).
sweep_gate_skips() {
  local answer
  answer="$(node "${PACKAGE_SRC_DIR}/sweep-gate.js" "$@" 2>/dev/null)" || return 1
  [[ "$answer" == "skip" ]]
}

# mem_marker_num <key> -> prints a number from the marker's "numbers" block, or nothing when absent or not numeric (same file, freshness and spacing rules as mem_marker_state).
mem_marker_num() {
  local f="${AGENT_MANAGER_MEM_PRESSURE_MARKER:-/dev/shm/agent-manager-mem-pressure.json}"
  sed -n "s/.*\"$1\": *\(-\?[0-9][0-9.]*\).*/\1/p" "$f" 2>/dev/null | head -n 1
}

# mem_tight_stalls -> exit 0 when a TIGHT marker shows real trouble and the lane should still yield; exit 1 when it is tight only on paper (swap nearly
# full with plenty of RAM and no stall, observed 2026-11-10: every lane idle for hours with 5.4 GB available). Yield when memory stall some >=
# AGENT_MANAGER_TIGHT_YIELD_MEM_SOME (5), io stall some >= AGENT_MANAGER_TIGHT_YIELD_IO_SOME (20), io stall full >= AGENT_MANAGER_TIGHT_YIELD_IO_FULL (5)
# or available RAM < AGENT_MANAGER_TIGHT_YIELD_AVAILABLE_MB (2048). A number that is missing from the marker counts as stall (fail closed to the old behaviour).
mem_tight_stalls() {
  local key lim val
  for key in mem_some io_some io_full available_mb; do
    val="$(mem_marker_num "$key")"
    [[ -n "$val" ]] || return 0
    case "$key" in
      mem_some) lim="${AGENT_MANAGER_TIGHT_YIELD_MEM_SOME:-5}" ;;
      io_some) lim="${AGENT_MANAGER_TIGHT_YIELD_IO_SOME:-20}" ;;
      io_full) lim="${AGENT_MANAGER_TIGHT_YIELD_IO_FULL:-5}" ;;
      available_mb) lim="${AGENT_MANAGER_TIGHT_YIELD_AVAILABLE_MB:-2048}" ;;
    esac
    [[ "$lim" =~ ^[0-9]+([.][0-9]+)?$ ]] || return 0
    if [[ "$key" == available_mb ]]; then
      awk -v a="$val" -v b="$lim" 'BEGIN{exit !(a+0 < b+0)}' && return 0
    else
      awk -v a="$val" -v b="$lim" 'BEGIN{exit !(a+0 >= b+0)}' && return 0
    fi
  done
  return 1
}

# mem_pressure_high -> exit 0 if the lane should yield this tick, 1 otherwise. Critical always yields; tight yields only while mem_tight_stalls says so.
# The yield line carries the marker's reason and numbers, so a swap-only block is obvious from the worker log.
mem_pressure_high() {
  local state reason
  if state="$(mem_marker_state)"; then
    case "$state" in
      critical|tight)
        if [[ "$state" == tight ]] && ! mem_tight_stalls; then return 1; fi
        reason="$(sed -n 's/.*"reason": *"\([^"]*\)".*/\1/p' "${AGENT_MANAGER_MEM_PRESSURE_MARKER:-/dev/shm/agent-manager-mem-pressure.json}" 2>/dev/null | head -n 1)"
        printf '[common] host memory pressure %s (broker marker): %s; avail %s MB, mem some %s%%, io some %s%%, io full %s%%\n' "$state" "${reason:-no reason}" \
          "$(mem_marker_num available_mb)" "$(mem_marker_num mem_some)" "$(mem_marker_num io_some)" "$(mem_marker_num io_full)" >>"${LOG_FILE:-/dev/null}" 2>&1
        return 0 ;;
      *) return 1 ;;
    esac
  fi
  node "${PACKAGE_SRC_DIR}/mem-guard.js" >>"${LOG_FILE:-/dev/null}" 2>&1
  [[ $? -eq 3 ]]
}

# Pipeline-wide single-flight mutex (2026-08-19, Grimmethy: "it's still running two jobs
# at once. We really need it to do one at a time" -- reported AFTER should_yield_for_
# model_swap's in-flight check above was already widened to treat any held lock, same
# model or not, as a reason to yield). That widening closed the wrong gap: it's a
# check-then-act heuristic with its own race -- two lanes can both read "nothing locked
# yet" and both decide to proceed before either one's advisory lock file (model-
# inflight-lock.js) actually exists, since the check happens once per TICK and the real
# lock isn't written until deep inside the eventual Ollama call, several steps later.
# Confirmed live: two lanes still ended up genuinely concurrent despite the widened
# check. flock is different in kind, not just degree: it's a kernel-enforced exclusive
# lock with no such window -- acquire_single_flight_lock BLOCKS until it can actually
# hold the lock, so there is no gap between "I checked" and "I have it" for another
# process to slip through. Callers wrap ONLY the real model call (local-worker.sh's
# process_drafting_file / review-runner.sh's review-task.js invocation), not the whole
# tick -- claiming a task, GPU-guard, task-generation etc. are all still allowed to run
# concurrently across lanes; only the actual GPU-consuming call is serialized, which is
# the one thing "one job at a time" is actually about.
#
# fd 200 is reserved for this across all three daemons -- picked well above any fd bash
# itself or these scripts' own `node -e` pipelines would ever naturally allocate, and
# distinct from the per-item `{VAR}` auto-allocated fds some node subprocess pipes use
# elsewhere in these scripts, so there's no risk of collision.
SINGLE_FLIGHT_LOCK_FD=200

# Holder record (src/endpoint-lock-holder.js owns the format: <lockfile>.holder.json). Bash only calls it; every helper fails open so a
# record problem never fails an acquired lock.
_sf_holder_js() {
  printf '%s/endpoint-lock-holder.js' "${PACKAGE_SRC_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../src}"
}

# single_flight_holder_write <lockfile>: records lane (AGENT_MANAGER_INSTANCE_ID), task (AGENT_MANAGER_TASK_ID, else AGENT_MANAGER_TASK), since and the endpoint key.
single_flight_holder_write() {
  local lockfile="$1"
  node -e '
    const path = require("path");
    const h = require(process.argv[1]);
    const { localOllamaLockKey } = require(path.join(path.dirname(process.argv[1]), "lib", "ollama-lock-key.js"));
    h.writeHolder(process.argv[2], {
      lane: process.env.AGENT_MANAGER_INSTANCE_ID || "unknown",
      task: process.env.AGENT_MANAGER_TASK_ID || process.env.AGENT_MANAGER_TASK || "unknown",
      since: new Date().toISOString(),
      endpointKey: localOllamaLockKey(process.env),
    });
  ' "$(_sf_holder_js)" "$lockfile" 2>/dev/null || printf '[single-flight] could not write holder record for %s\n' "$lockfile" >&2
  return 0
}

# single_flight_holder_report <lockfile>: prints who holds the lock, from the record.
single_flight_holder_report() {
  local line
  line="$(node -e '
    const r = require(process.argv[1]).readHolder(process.argv[2]);
    if (!r) { console.log("holder unknown"); process.exit(0); }
    console.log("held by lane=" + r.lane + " task=" + r.task + " since=" + r.since + " endpoint=" + r.endpointKey + " stale=" + r.stale);
  ' "$(_sf_holder_js)" "$1" 2>/dev/null)" || line="holder unknown"
  printf '[single-flight] %s\n' "${line:-holder unknown}" >&2
  return 0
}

# single_flight_holder_probe_release <lockfile> <url>: one probe of the holder's own endpoint. On connection refused the record is marked stale
# (and kept) and the flock is released so a dead endpoint does not block other lanes; returns 1 then, else 0.
single_flight_holder_probe_release() {
  local out
  out="$(node -e '
    require(process.argv[1]).probeHolderEndpoint(process.argv[2], process.argv[3]).then((r) => console.log(r.refused ? "refused" : "ok"), () => console.log("ok"));
  ' "$(_sf_holder_js)" "$1" "$2" 2>/dev/null)" || return 0
  if [[ "$out" == "refused" ]]; then
    eval "exec ${SINGLE_FLIGHT_LOCK_FD}>&-" 2>/dev/null || true
    return 1
  fi
  return 0
}

acquire_single_flight_lock() {
  # 2026-08-24 (Grimmethy: "move the user interaction to the highest priority possible...
  # no matter what other tasks may be in queue, if a user interaction shows up, it's
  # next"): caught live -- a Discuss session waiting on this exact lock lost race after
  # race against worker-1 continuously reclaiming it for its next queued task, and sat
  # for minutes before failing. A held flock genuinely can't be interrupted mid-call (and
  # shouldn't be -- killing a half-finished generation wastes real work), so this can't
  # give Discuss the CURRENT call; what it CAN do is stop this lane from immediately
  # racing to reclaim the lock for its NEXT task the instant the current holder releases.
  # .discuss-waiting/ (Python's single_flight_lock.py drops a per-waiter marker file in
  # here before blocking on its own flock, removes it the moment it actually acquires) is
  # a plain advisory directory, not itself a lock -- a worker/reviewer that sees it
  # non-empty just backs off a few seconds before attempting its own acquire, real
  # headroom for Discuss's already-parked blocking flock() call to win the wakeup race
  # once the current holder lets go. A directory of per-waiter files, not one shared
  # flag, so a second concurrent Discuss session's priority isn't silently cleared the
  # instant the first one gets the lock.
  #
  # Optional $1 key (2026-08-25, root-caused live): single-flight-lock.js's own
  # per-model locking (2026-08-25, same day) switched worker-1/worker-reasoning's real
  # Ollama calls to a MODEL-KEYED lockfile (.pipeline-single-flight.<model>.lock) but
  # this bash function stayed hardcoded to the old global, unkeyed one -- its own header
  # comment called the gap "a known, accepted, low-frequency risk" on the theory that
  # Ollama's own -np 1 slot would still serialize same-model requests as a fallback.
  # Confirmed live that assumption is wrong: reviewer and worker-1 hitting the SAME
  # default model through two DIFFERENT lockfiles produced a real, repeating "timed out
  # waiting for llama-server to start: context canceled" cycle in Ollama's own log --
  # concurrent LOAD attempts collide and cancel each other, not just generation slots,
  # so this was never actually rare or low-cost. Sanitization mirrors single-flight-
  # lock.js's lockFileName() exactly (same regex, same collapsing, same default-to-global
  # when no key given) so both sides compute the IDENTICAL path for the same model name --
  # that identity is the entire mechanism; a bash `sed` step that drifted from the JS
  # regex even slightly would silently recreate this exact bug.
  local key="${1:-}"
  local skip="${2:-}"
  local lockfile queue_dir
  if [[ -n "$key" ]]; then
    local safe_key
    safe_key="$(printf '%s' "$key" | sed -E 's/[^A-Za-z0-9._-]+/_/g')"
    lockfile="${INSTANCES_DIR}/.pipeline-single-flight.${safe_key}.lock"
    queue_dir="${INSTANCES_DIR}/.pipeline-single-flight-queue.${safe_key}"
  else
    lockfile="${INSTANCES_DIR}/.pipeline-single-flight.lock"
    queue_dir="${INSTANCES_DIR}/.pipeline-single-flight-queue"
  fi
  local priority_dir="${INSTANCES_DIR}/.discuss-waiting"
  local timeout_secs="${SINGLE_FLIGHT_LOCK_TIMEOUT_SECS:-600}"

  # Discuss-priority backoff: a user-interactive waiter (the dashboard drops a FRESH marker
  # in .discuss-waiting/ and re-touches it for the whole Chat/Discuss turn) makes this lane
  # yield the GPU until the newest marker's mtime goes stale (>15s) or it is removed. Was a
  # flat 8s wall -- far too short for a multi-turn chat turn (2026-09-02). AGENT_MANAGER_
  # PRIORITY_HOLDER (set on the chat turn's own node child) skips this entirely.
  if [[ -z "${AGENT_MANAGER_PRIORITY_HOLDER:-}" && -z "$skip" ]]; then
    local waited=0 fresh_secs=15 max_wait="${DISCUSS_PRIORITY_MAX_WAIT_SEC:-900}"
    while (( waited < max_wait )); do
      local newest_age=99999 now_s f mt
      now_s="$(date +%s)"
      for f in "$priority_dir"/*; do
        [[ -e "$f" ]] || continue
        mt="$(stat -c %Y "$f" 2>/dev/null || echo 0)"
        (( now_s - mt < newest_age )) && newest_age=$((now_s - mt))
      done
      (( newest_age > fresh_secs )) && break
      sleep 1
      waited=$((waited + 1))
    done
  fi

  # FIFO ticket queue (2026-08-31): flock(2) has no ordering guarantee, so under
  # sustained contention a third consumer starves -- confirmed live over the entire life
  # of the project, and root-caused on task bra-1788142124203 where a worker lane lost
  # the acquire race for 600s straight, every attempt, against worker-1 + this reviewer.
  # single-flight-lock.js's acquire() (the worker lanes) now enqueues a timestamped
  # ticket and only attempts the real flock once it holds the OLDEST live ticket; this
  # function does the identical thing so the reviewer takes its fair turn in the SAME
  # queue instead of cutting the worker line. Ticket name = <20-digit ms>.<pid>.<8 hex>,
  # byte-identical to the JS scheme (String(Date.now()).padStart(20,'0') + '.' + pid +
  # '.' + 8 random hex) so a JS-written and a bash-written ticket sort against each other
  # correctly -- that identity is the entire mechanism, same as the lockfile name.
  # The final flock(2) is still the real mutual-exclusion primitive; the queue only
  # decides who attempts it next.
  mkdir -p "$queue_dir"
  local ticket_name ticket
  ticket_name="$(printf '%020d.%d.%04x%04x' "$(date +%s%3N)" "$$" "$RANDOM" "$RANDOM")"
  ticket="${queue_dir}/${ticket_name}"
  : > "$ticket"

  local overall_deadline=$(( $(date +%s) + timeout_secs ))
  local stale_secs=$(( timeout_secs * 2 ))
  local acquired=1  # 0 == success, bash-style

  # Open the real lockfile fd once; only flock it once we reach the head of the queue.
  eval "exec ${SINGLE_FLIGHT_LOCK_FD}>\"\$lockfile\""

  while :; do
    (( $(date +%s) >= overall_deadline )) && break

    # Sweep stale tickets: owning pid gone, or file older than 2x the timeout (a hard-
    # killed process that never cleaned up -- same failure the -w bound was added for).
    local now_s f base fpid mtime
    now_s="$(date +%s)"
    for f in "$queue_dir"/*; do
      [[ -e "$f" ]] || continue
      base="$(basename "$f")"
      [[ "$base" =~ ^[0-9]{20}\.([0-9]+)\. ]] || continue
      fpid="${BASH_REMATCH[1]}"
      if ! kill -0 "$fpid" 2>/dev/null; then
        rm -f "$f" 2>/dev/null
        continue
      fi
      mtime="$(stat -c %Y "$f" 2>/dev/null || echo "$now_s")"
      (( now_s - mtime > stale_secs )) && rm -f "$f" 2>/dev/null
    done

    # Am I at the head of the line?
    local head
    head="$(am_single_flight_head "$queue_dir")"
    if [[ -n "$head" && "$head" != "$ticket_name" ]]; then
      sleep 0.5  # poll-ok: queue poll cadence (re-reads the head each tick), not a retry loop
      continue
    fi

    # At the head -- attempt the real flock. Cap each attempt so a non-participating
    # holder mid-call can't consume the whole remaining deadline in one blocking wait.
    local remaining=$(( overall_deadline - $(date +%s) ))
    (( remaining < 1 )) && remaining=1
    local attempt=30
    (( remaining < attempt )) && attempt="$remaining"
    if flock -w "$attempt" "$SINGLE_FLIGHT_LOCK_FD"; then
      acquired=0
      break
    fi
    # Holder outlasted this attempt window -- re-check the queue and retry.
  done

  rm -f "$ticket" 2>/dev/null

  if (( acquired != 0 )); then
    # Never got it. Close the fd we opened and report an infra-shaped failure -- the
    # caller (review-runner.sh) checks the return code and synthesizes a "timed out"
    # review_result that INFRA_FAILURE_PATTERN matches, so the task gets bounded requeue
    # rounds rather than a silent permanent hang (the 2026-08-27 incident this bound was
    # first added for).
    eval "exec ${SINGLE_FLIGHT_LOCK_FD}>&-" 2>/dev/null || true
    printf '[single-flight] lock acquisition timed out after %ss waiting for lock '\''%s'\'' (never reached the head of the FIFO queue)\n' "$timeout_secs" "${key:-(default)}" >&2
    single_flight_holder_report "$lockfile"
    return 1
  fi
  single_flight_holder_write "$lockfile"
  # The holder checks its own endpoint once (only when OLLAMA_URL is set): a refused endpoint marks the record stale and frees the flock.
  if [[ -n "${OLLAMA_URL:-}" ]] && ! single_flight_holder_probe_release "$lockfile" "$OLLAMA_URL"; then
    printf '[single-flight] endpoint %s refused; holder marked stale and lock released\n' "$OLLAMA_URL" >&2
    return 1
  fi
  return 0
}

# am_single_flight_head <qdir> -> prints the head ticket name of a single-flight queue, or nothing when the queue is empty. The head is the lowest rank, then the
# oldest name, over names matching ^[0-9]{20}\. ; a ticket whose rank text is empty, unreadable or non-integer counts as rank 2. Other copy of this rule: queueHead(qdir)
# in src/single-flight-lock.js (the reference) -- keep the two in step. Builtins only, no forks per tick: nullglob and LC_ALL are saved and restored.
am_single_flight_head() {
  local qdir="$1" f base text rank sign t
  local best="" best_rank=0
  local had_lc="${LC_ALL+set}" old_lc="${LC_ALL-}" saved_nullglob
  saved_nullglob="$(shopt -p nullglob)"
  shopt -s nullglob
  LC_ALL=C
  for f in "$qdir"/*; do
    base="${f##*/}"
    [[ "$base" =~ ^[0-9]{20}\. ]] || continue
    text=""
    if [[ -r "$f" ]]; then
      { text="$(<"$f")"; } 2>/dev/null || text=""
    fi
    text="${text#"${text%%[![:space:]]*}"}"
    text="${text%"${text##*[![:space:]]}"}"
    rank=2
    if [[ "$text" =~ ^[+-]?[0-9]+$ ]]; then
      sign=""; t="$text"
      if [[ "$t" == -* ]]; then sign="-"; t="${t#-}"; elif [[ "$t" == +* ]]; then t="${t#+}"; fi
      rank=$(( ${sign}10#${t} ))
    fi
    if [[ -z "$best" ]] || (( rank < best_rank )) || { (( rank == best_rank )) && [[ "$base" < "$best" ]]; }; then
      best="$base"; best_rank="$rank"
    fi
  done
  eval "$saved_nullglob"
  if [[ -n "$had_lc" ]]; then LC_ALL="$old_lc"; else unset LC_ALL; fi
  [[ -z "$best" ]] || printf '%s\n' "$best"
  return 0
}

release_single_flight_lock() {
  eval "exec ${SINGLE_FLIGHT_LOCK_FD}>&-" 2>/dev/null || true
}


# Redacts likely-credential substrings from text before it's written to a shared log file
# (e.g. Ornith Live Log.md, which can live in a synced SecondBrain vault) -- deep_dive/
# project_search/arch_import embed real third-party content in prompts, and that content
# can legitimately contain a real leaked credential. Pattern list ported verbatim from
# agent-manager-common.ps1's $CredentialLogPatterns. Reads stdin, writes stdout.
protect_log_secrets() {
  node -e '
    const patterns = [
      /\b(sk|key|ak|api[_-]?key)[_-][\w-]{20,}\b/gi,
      /Bearer\s+[\w\-.~+\/]+=*/gi,
      /\b[A-Za-z0-9+\/]{40,}={0,2}\b/g,
      /\bAKIA[A-Z0-9]{16}\b/g,
      /password\s*[:=]\s*\S+/gi,
      /[\w.+-]+@[\w-]+\.[\w.]+:[\S]+/g,
      /\bgh[ps]_[A-Za-z0-9_]{36,}\b/g,
      /\bnpm_[A-Za-z0-9]{36,}\b/g,
      /\bxox[bpas]-[\w-]{10,}\b/g,
      /\b[sr]k_(live|test)_[A-Za-z0-9]{20,}\b/g,
      /\bsk-ant-[\w-]{20,}\b/g,
      /-----BEGIN\s+(RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g,
      /\b(postgres|mysql|mongodb(\+srv)?|redis):\/\/[^\s]+/gi,
      /\btoken\s*[:=]\s*[\w\-.~+\/]{20,}/gi,
    ];
    let text = require("fs").readFileSync(0, "utf8");
    for (const p of patterns) text = text.replace(p, "[REDACTED]");
    process.stdout.write(text);
  '
}

# Reads a single top-level field from a task JSON file, printing its string value to
# stdout. Prints nothing (not an error) if the file is missing/unparseable/the field is
# absent -- callers treat empty output as "skip this item", same as the .ps1 try/catch-to-
# empty-string pattern.
read_task_field() {
  local path="$1" field="$2"
  node -e '
    try {
      const o = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const v = o[process.argv[2]];
      if (v !== undefined && v !== null) process.stdout.write(String(v));
    } catch (e) {}
  ' "$path" "$field" 2>/dev/null
}

# Writes a task JSON document (given on stdin) to $path, creating the parent directory
# first -- a plain `>` redirect doesn't create missing parent dirs, and queue/review/ not
# existing yet was a real outage class in the PS version for exactly this reason (every
# task that finished its pass sequence died handing its draft to review). Every queue-state
# writer in the three daemon scripts should go through this, not a raw redirect.
write_task_json() {
  local path="$1"
  mkdir -p "$(dirname "$path")"
  cat > "$path"
}

# Mutates a task JSON file in place, adding blockedReason (and optionally blockedStage).
# blockedStage='review' is the ONLY thing queue-watchdog's reject-retry-requeue logic may
# treat as a genuine review-stage rejection -- never infer it from "has ornithVotes" alone
# (an apply-stage failure can still carry votes from an earlier, unrelated successful
# review). This function is the single place that sets it, matching what
# agent-manager-common.ps1's Set-TaskBlockedStage docs require.
set_task_blocked_stage() {
  local path="$1" reason="$2" stage="${3:-}"
  node -e '
    const fs = require("fs");
    const [path, reason, stage] = process.argv.slice(1);
    const o = JSON.parse(fs.readFileSync(path, "utf8"));
    o.blockedReason = reason;
    if (stage) o.blockedStage = stage;
    fs.writeFileSync(path, JSON.stringify(o, null, 2));
  ' "$path" "$reason" "$stage"
}

# True (exit 0) only if this task's blockedStage is exactly 'review'.
test_review_rejection() {
  local path="$1"
  local stage
  stage="$(read_task_field "$path" blockedStage)"
  [[ "$stage" == "review" ]]
}

# Ports Write-HeartbeatFile's stateSince-preservation logic: the same (status,pass,taskId)
# tuple AND the same pid as the previous write keeps the original transition timestamp --
# a stateless per-call writer can only tell "did state change" by reading its own prior
# file back. Any difference (or a missing/unreadable previous file, e.g. first write after
# a restart) resets stateSince to now. Powers the dashboard's "how long in current state"
# tracker (Workers tab).
write_heartbeat_file() {
  local instance_id="$1" status="$2" model="${3:-}" task_id="${4:-}" pass="${5:-}" started_at="${6:-}"
  # Approved currentPass values -- must match APPROVED_PASS_SET in src/heartbeat.js (HUB1142).
  if [[ -n "$pass" ]]; then
    case "$pass" in
      plan|implement|critique|review|apply|revise|harness-search|local-agentic|ram|gpu-session|model-warmup|endpoint-unreachable|draft|dial|site-in-use|planlimit|orient|plan-critique|implement-retry|decompose-check|candidate-premise|deep-dive-grounding|local-agentic-write) ;;
      *) echo "write_heartbeat_file: unapproved currentPass \"$pass\"" >&2; return 1 ;;
    esac
  fi
  local hb_path="${INSTANCES_DIR}/${instance_id}.json"
  local hb_js="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd)/src/heartbeat.js"
  mkdir -p "$INSTANCES_DIR"
  node -e '
    const fs = require("fs");
    const [hbPath, instanceId, status, model, taskId, pass, startedAt, pid, ledgerDir, hbJs] = process.argv.slice(1);
    let prevStatus;
    const now = new Date().toISOString();
    let stateSince = now;
    try {
      const prev = JSON.parse(fs.readFileSync(hbPath, "utf8"));
      prevStatus = prev.status;
      const prevKey = `${prev.status}|${prev.currentPass || ""}|${prev.currentTaskId || ""}`;
      const key = `${status}|${pass}|${taskId}`;
      if (prevKey === key && prev.stateSince && String(prev.pid) === pid) stateSince = prev.stateSince;
    } catch (e) {}
    const hb = {
      // daemonPid (2026-09-07, Grimmethy: the p40 has 2 tasks running on it and the
      // gtx is idle -- root-caused live): this bash daemon is the ONLY writer of
      // daemonPid, always its own stable dollar-dollar pid -- see src/heartbeat.js for
      // why plain pid (overwritten by a spawned child process own pid while a real
      // call is in flight) is not safe for check_instance_liveness to trust as owner
      // identity. pid stays exactly as before (whichever process most recently wrote a
      // heartbeat -- the dashboard display/cost-attribution still wants that), this
      // just adds a second, narrower field for the ONE thing that actually needs a
      // stable identity.
      instanceId, pid: Number(pid), daemonPid: Number(pid), model: model || null, status,
      currentTaskId: taskId || null, currentPass: pass || null,
      lastHeartbeat: now, stateSince,
    };
    if (startedAt) hb.startedAt = startedAt;
    // Borrowed-project label (docs/design-notes/idle-pool-borrowing.md): set only while this lane runs a task of another suite project.
    if (process.env.AGENT_MANAGER_BORROWING_FROM) hb.project = process.env.AGENT_MANAGER_BORROWING_FROM;
    fs.writeFileSync(hbPath, JSON.stringify(hb, null, 2));
    // Lane state ledger (FF-5): append one row on a real status change, reusing src/heartbeat.js appendLaneStateRow. A failed require or append never fails the heartbeat write.
    if (ledgerDir && hbJs && (prevStatus === undefined || prevStatus !== status)) {
      try {
        const { appendLaneStateRow } = require(hbJs);
        appendLaneStateRow(ledgerDir, { at: now, lane: instanceId, status, taskId: taskId || null, pass: pass || null });
      } catch (e) { process.stderr.write("lane-state ledger append skipped: " + e.message + "\n"); }
    }
  ' "$hb_path" "$instance_id" "$status" "$model" "$task_id" "$pass" "$started_at" "${AGENT_MANAGER_DAEMON_PID:-$$}" "$INSTANCES_DIR" "$hb_js"
}

# Startup liveness check -- adapted from taskmesh's dead-worker detection
# (detectDeadWorkers: check lastHeartbeat against a timeout, mark DEAD, recover) and
# taskforge's companion principle that a lease must comfortably exceed the heartbeat
# interval (scouted-repo survey, 2026-08-16). Refuses to start under an instanceId a
# DIFFERENT, still-alive process already holds, instead of silently overwriting its
# heartbeat and creating a duplicate claimant -- exactly CONTEXT.md's "Duplicate
# instance" entry ("two or more processes sharing the same instanceId... root-caused
# but not yet fixed in code as of 2026-07-19"), watched happen live this session: an
# EPIPE crash auto-restarted local-worker.sh worker-1 while a second worker-1 was
# ALSO started manually, both racing to write instances/worker-1.json and claim from
# the same drafting/worker-1/ folder. write_heartbeat_file (above) still writes
# unconditionally on every tick -- this is a one-time gate at startup only, before the
# main loop's first claim, not a per-tick check (a per-tick check can't prevent the
# race that matters: the SECOND process's first claim, which happens before its first
# heartbeat write).
#
# A stale heartbeat (older than 3x this daemon's own tick interval -- comfortably more
# than one missed tick, matching taskforge's "lease must exceed heartbeat" ratio) or a
# dead pid means the previous holder is gone, not still alive -- takeover proceeds
# normally (logged, not silent) rather than refusing forever on an abandoned file.
# Claude rate-limit gate. budget-monitor.js's isBudgetHealthy() (see that module's own
# header) reads Claude Code's own local transcript for a real rate-limit-hit event -- it
# existed and was already wired into review-runner.ps1/apply-runner.ps1 (both check it
# before spending a pass), but was never ported to any Linux daemon: claude-client.js
# itself has no rate-limit awareness at all (its only retry logic is for degenerate
# output), so nothing here previously stopped a worker/reviewer from repeatedly trying --
# and failing -- to start Claude-backed work while rate-limited, instead of backing off
# until the known reset time. Prints the reason to stdout either way (for the caller to
# log); exit 0 means healthy, exit 1 means back off Claude-backed work this tick. A
# missing script or a monitor failure is treated as healthy (fail open), same "a check
# failing here must never block the tick" rule gpu-guard.js's own header documents --
# this is a budget hint, not a correctness gate.
check_budget_healthy() {
  local budget_script="${PACKAGE_SRC_DIR}/../budget-monitor.js"
  [[ -f "$budget_script" ]] || return 0
  node -e '
    try {
      const { isBudgetHealthy } = require(process.argv[1]);
      const b = isBudgetHealthy();
      console.log(b.reason);
      process.exit(b.healthy ? 0 : 1);
    } catch (e) {
      console.log("budget-monitor.js error (treating as healthy): " + e.message);
      process.exit(0);
    }
  ' "$budget_script"
}

check_instance_liveness() {
  local instance_id="$1"
  local hb_path="${INSTANCES_DIR}/${instance_id}.json"
  [[ -f "$hb_path" ]] || return 0

  # Already claimed by live pid check (2026-08-22, Grimmethy: the p40 has 2 tasks running on it and the
  # gtx is idle -- root-caused live): this bash daemon is the ONLY writer of
  # daemonPid, always its own stable dollar-dollar pid -- see src/heartbeat.js for
  # why plain pid (overwritten by a spawned child process own pid while a real
  # call is in flight) is not safe for check_instance_liveness to trust as owner
  # identity. Uses checkLaneOwner (src/pid-check.js) to verify the recorded owner
  # process is still the lane's own -- a stale heartbeat after a reboot can name a
  # pid another program now holds, which would otherwise refuse the lane to start
  # (confirmed live: instances/worker-cloud2.json held pid and daemonPid 1031, status
  # 'stopped', from before the reboot; after it, pid 1031 was 'node bin/cloud-providers.js',
  # another program; the lane refused to start, 601 restarts by its unit). 'gone' lets
  # the lane start; 'alive' or 'unknown' refuses as before. Keeps the existing comment
  # about two daemons for one lane.
  local owner
  owner="$(node -e '
    const { checkLaneOwner } = require("'"$PACKAGE_SRC_DIR"'/pid-check.js");
    const fs = require("fs");
    const [hbPath, myPid] = process.argv.slice(1);
    let hb;
    // A half-written file (power cut), or one that names no process, claims nothing: the lane starts and writes a new one.
    try { hb = JSON.parse(fs.readFileSync(hbPath, "utf8")); } catch { console.log("gone"); process.exit(0); }
    const ownerPid = hb && (hb.daemonPid != null ? hb.daemonPid : hb.pid);
    if (!ownerPid || String(ownerPid) === myPid) { console.log("gone"); process.exit(0); }
    const result = checkLaneOwner({
      pid: hb.pid,
      daemonPid: hb.daemonPid,
      lastHeartbeat: hb.lastHeartbeat,
      startedAt: hb.startedAt,
      laneScript: hb.laneScript,
      laneId: hb.instanceId,
    });
    console.log(result);
  ' "$hb_path" "$$")" || owner="unknown"
  # Strip whitespace/newlines from the result
  owner="${owner#"${owner%%[![:space:]]*}"}"
  owner="${owner%"${owner##*[![:space:]]}"}"

  if [[ "$owner" == "gone" ]]; then
    return 0
  fi
  # 'alive' or 'unknown' -- refuse duplicate
  printf '[%s] refusing to start: instances/%s.json is already claimed by %s pid -- exiting instead of duplicating it. If that process is actually gone (e.g. the machine crashed without cleanup), delete %s and retry.\n' \
    "$instance_id" "$instance_id" "$owner" "$hb_path" >&2
  return 1
}

# reload_lane_rules [instance_id] -> re-reads this lane's taskClasses and reviewer daemon from src/lanes.js --env (one node spawn), so a lanes.json
# edit reaches a running worker without a restart. Gated on a bash -nt test: node runs only when lanes.json is newer than LANE_RULES_STAMP, so an
# unchanged registry costs no spawn. Sets LANE_RULES_TASK_CLASSES, LANE_RULES_REVIEWS, LANE_RULES_PROJECTS, LANE_RULES_RAISED_FROM_PREFIX
# and (cloud lanes only) LANE_RULES_CLOUD_REVIEWS. A failed call or missing keys keeps the last good values.
# The stamp is touched on every path inside the gate, so a failing call is not retried until lanes.json changes again. Logs one line only when a value
# changes. No timer or loop here: the caller's tick is the trigger.
reload_lane_rules() {
  local id="${1:-${AGENT_MANAGER_INSTANCE_ID:-}}"
  local here
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  local lanes_json="${AGENT_MANAGER_LANES_PATH:-${here}/../lanes.json}"
  local lanes_js="${here}/../src/lanes.js"
  local stamp="${LANE_RULES_STAMP:-${TEMP_DIR:-/tmp}/lane-rules.stamp}"
  [[ -n "$id" && -f "$lanes_js" ]] || return 0
  [[ "$lanes_json" -nt "$stamp" ]] || return 0

  local out rc=0
  out="$(node "$lanes_js" --env "$id" 2>/dev/null)" || rc=$?
  # Touched before the verdict: a failed call must not be retried every tick until lanes.json changes.
  touch "$stamp" 2>/dev/null || true
  [[ $rc -eq 0 ]] || return 0

  printf '%s\n' "$out" | grep -q '^LANE_TASK_CLASSES=' || return 0
  printf '%s\n' "$out" | grep -q '^LANE_REVIEWS=' || return 0
  local classes reviews cloud_reviews projects raised_from_prefix
  classes="$(printf '%s\n' "$out" | sed -n 's/^LANE_TASK_CLASSES=//p' | head -n 1)"
  reviews="$(printf '%s\n' "$out" | sed -n 's/^LANE_REVIEWS=//p' | head -n 1)"
  cloud_reviews="$(printf '%s\n' "$out" | sed -n 's/^LANE_CLOUD_REVIEWS=//p' | head -n 1)"   # cloud lanes only (true|false); empty for every other lane
  projects="$(printf '%s\n' "$out" | sed -n 's/^LANE_PROJECTS=//p' | head -n 1)"
  raised_from_prefix="$(printf '%s\n' "$out" | sed -n 's/^LANE_RAISED_FROM_PREFIX=//p' | head -n 1)"

  if [[ "${LANE_RULES_TASK_CLASSES-__unset__}" != "$classes" || "${LANE_RULES_REVIEWS-__unset__}" != "$reviews" || "${LANE_RULES_CLOUD_REVIEWS-__unset__}" != "$cloud_reviews" || "${LANE_RULES_PROJECTS-__unset__}" != "$projects" || "${LANE_RULES_RAISED_FROM_PREFIX-__unset__}" != "$raised_from_prefix" ]]; then
    printf '[%s] lane rules: taskClasses=%s reviews=%s%s projects=%s raisedFromPrefix=%s\n' "$id" "${classes:-any}" "${reviews:-none}" "${cloud_reviews:+ cloudReviews=$cloud_reviews}" "${projects:-any}" "${raised_from_prefix:-any}" >&2
  fi
  LANE_RULES_TASK_CLASSES="$classes"
  LANE_RULES_REVIEWS="$reviews"
  LANE_RULES_CLOUD_REVIEWS="$cloud_reviews"
  LANE_RULES_PROJECTS="$projects"
  LANE_RULES_RAISED_FROM_PREFIX="$raised_from_prefix"
  return 0
}
