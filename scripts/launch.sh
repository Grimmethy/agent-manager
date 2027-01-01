#!/usr/bin/env bash
# Bash-only port of launch.bat: starts the agent-manager dashboard, and (if a project is
# already configured in agent-manager.env) the pipeline daemons, as background processes
# with their own log/pid files under ~/.local/state/agent-manager -- no console windows
# here the way launch.bat spawns on Windows, since there's no Linux equivalent of "start
# in a new visible window" that's this portable. Safe to run repeatedly: skips anything
# already running instead of double-starting it.
set -u
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_DIR"

ENV_FILE="${REPO_DIR}/agent-manager.env"
if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

STATE_DIR="${HOME}/.local/state/agent-manager"
LOG_DIR="${STATE_DIR}/logs"
PID_DIR="${STATE_DIR}/pids"
mkdir -p "$LOG_DIR" "$PID_DIR"

# A launch ends the stopped state: scripts/stop.sh leaves the pipeline-stopped marker, which detached plugin drains read to know the pipeline is stopped (they exit at the top of
# a tick and the watchdog triggers start none while it exists). Removed before anything starts, so a started pipeline never reads as stopped.
rm -f "${STATE_DIR}/pipeline-stopped"

# Starting the pipeline by hand is an explicit "GPU work now" signal -- it stomps any
# ComfyUI GPU lease PromptForge left behind (see comfyui_lease_held in
# agent-manager-common.sh). An in-flight generation loses this round (gpu-guard.js will
# /free its models on the next tick, the job errors cleanly); the next generation
# re-acquires the lease and the pipeline yields again. Last explicit action wins.
COMFY_LEASE_PATH="${AGENT_MANAGER_COMFY_LEASE_PATH:-${STATE_DIR}/comfyui-lease.json}"
if [[ -f "$COMFY_LEASE_PATH" ]]; then
  rm -f "$COMFY_LEASE_PATH" \
    && echo "[launch] cleared ComfyUI GPU lease ($COMFY_LEASE_PATH) -- explicit pipeline start takes the GPU"
fi

# Forge family exclusion: the pipeline and the Forge family (ComfyUI) never hold the GPU together
# (agent-manager-gpu-broker Docs/GPU_FAMILY_PROTOCOL.md). Besides deleting the lease, ask PromptForge to end its session and
# stop ComfyUI right now instead of waiting for its keeper to notice (~20 s). Best-effort: PromptForge may be down.
source "${SCRIPT_DIR}/agent-manager-common.sh"
GPU_BROKER_URL="$(gpu_broker_url)"
if command -v curl >/dev/null 2>&1; then
  yield_out="$(curl -s -m 30 -X POST "${GPU_BROKER_URL}/api/gpu/yield" 2>/dev/null || true)"
  [[ -n "$yield_out" ]] && echo "[launch] Forge GPU yield: $yield_out"
fi

AGENT_MANAGER_DASHBOARD_PORT="${AGENT_MANAGER_DASHBOARD_PORT:-7420}"

# orc-common.sh and downstream scripts hard-requires MODEL_URL, HOME_LOGS already exported.
echo "[launch] Repo root: $REPO_DIR"
export MODEL_URL="${MODEL_URL:-$REPO_DIR/model.example}"
export HOME_LOGS="${HOME_LOGS:-$LOG_DIR}"

# Snapshot file for queue tick sharing: --snapshot-file CLI flag wins, then
# QUEUE_SNAPSHOT_FILE env var, then a default path built from
# AGENT_MANAGER_INSTANCE_ID. Exported so every child daemon (workers,
# review-runner, queue-watcher, apply-loop) inherits it without per-script
# re-parsing. liveSiblingsOnBranch in src/lib/shared-branch.js reads it via
# process.env.QUEUE_SNAPSHOT_FILE when provided.
_SNAPSHOT_FILE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --snapshot-file)
      if [[ -n "${2:-}" ]]; then
        _SNAPSHOT_FILE="$2"
        shift 2
      else
        echo "[launch] --snapshot-file requires a path argument" >&2
        shift
      fi
      ;;
    *)
      shift
      ;;
  esac
done
if [[ -z "$_SNAPSHOT_FILE" && -n "${QUEUE_SNAPSHOT_FILE:-}" ]]; then
  _SNAPSHOT_FILE="$QUEUE_SNAPSHOT_FILE"
elif [[ -z "$_SNAPSHOT_FILE" && -n "${AGENT_MANAGER_INSTANCE_ID:-}" ]]; then
  _SNAPSHOT_FILE="/dev/shm/agent-manager-queue-tick-${AGENT_MANAGER_INSTANCE_ID}.json"
fi
if [[ -n "$_SNAPSHOT_FILE" ]]; then
  export QUEUE_SNAPSHOT_FILE="$_SNAPSHOT_FILE"
  printf '[launch] QUEUE_SNAPSHOT_FILE=%s\n' "$_SNAPSHOT_FILE"
fi

is_running() {
  local pidfile="$1"
  [[ -f "$pidfile" ]] && kill -0 "$(cat "$pidfile")" 2>/dev/null
}

start_bg() {
  local name="$1" pidfile="$2" logfile="$3"; shift 3
  if is_running "$pidfile"; then
    printf '[launch] %s already running (pid %s) -- skipping.\n' "$name" "$(cat "$pidfile")"
    return
  fi
  nohup "$@" > "$logfile" 2>&1 &
  echo $! > "$pidfile"
  printf '[launch] started %s (pid %s), logging to %s\n' "$name" "$!" "$logfile"
}

# --- required plugins (begin) ---
# config/required-plugins.json lists the plugins Agent Manager cannot run without (src/required-plugins.js; docs/PLUGIN_API.md "Required plugins"). A missing or
# out-of-range one is a LOUD failure, never skipped silently: the status goes to stdout like the rest of this script, the error to stderr, no pipeline daemon is started (the dashboard still is, so its status can show
# what is wrong) and this script exits with the check's code (3 unmet, 2 unusable config) after everything else has run.
_REQUIRED_PLUGINS_RC=0
node "${REPO_DIR}/src/required-plugins.js" || _REQUIRED_PLUGINS_RC=$?
# --- required plugins (end) ---

# --- TokenFold (optional token-compression proxy, github.com same-owner tokenfold repo) ---
# When a TokenFold checkout is present (default: a sibling of this repo) and not disabled
# via AGENT_MANAGER_TOKENFOLD=false, start its proxy in front of Ollama and reroute
# OLLAMA_URL through it BEFORE any pipeline daemon starts, so every /api/generate and
# /api/chat call the workers/reviewers make is transparently encoded/decoded. Savings are
# visible live at http://localhost:<port>/tokenfold/dashboard. The reroute only happens
# after a positive /healthz check -- a missing venv or a proxy that fails to come up means
# the pipeline runs direct-to-Ollama exactly as before, never half-routed.
# Source resolution, first match wins: an explicit TOKENFOLD_DIR, a standalone checkout
# next to this repo, then the vendored snapshot at vendor/tokenfold (present in every
# clone of this repo, so TokenFold works with no second download). A checkout's own
# linux/.venv is used when it has one; otherwise (the vendored copy, or a fresh checkout)
# a venv is provisioned once under the state dir and reused thereafter.
TOKENFOLD_PORT="${TOKENFOLD_PORT:-9339}"
TOKENFOLD_DIR="${TOKENFOLD_DIR:-}"
if [[ -z "$TOKENFOLD_DIR" ]]; then
  for cand in "${REPO_DIR%/*}/tokenfold" "${REPO_DIR}/vendor/tokenfold"; do
    [[ -f "${cand}/core/pyproject.toml" ]] && TOKENFOLD_DIR="$cand" && break
  done
fi
TOKENFOLD_PY="${TOKENFOLD_DIR}/linux/.venv/bin/python"
if [[ "${AGENT_MANAGER_TOKENFOLD:-true}" != "false" && -n "$TOKENFOLD_DIR" && ! -x "$TOKENFOLD_PY" ]]; then
  TOKENFOLD_VENV="${STATE_DIR}/tokenfold-venv"
  if [[ ! -x "${TOKENFOLD_VENV}/bin/python" ]]; then
    printf '[launch] provisioning TokenFold venv at %s (first launch only)...\n' "$TOKENFOLD_VENV"
    if python3 -m venv "$TOKENFOLD_VENV" \
        && "${TOKENFOLD_VENV}/bin/pip" install -q "${TOKENFOLD_DIR}/core"; then
      printf '[launch] TokenFold venv ready.\n'
    else
      printf '[launch] TokenFold venv provisioning failed -- running direct to Ollama this launch.\n'
      rm -rf "$TOKENFOLD_VENV"
    fi
  fi
  [[ -x "${TOKENFOLD_VENV}/bin/python" ]] && TOKENFOLD_PY="${TOKENFOLD_VENV}/bin/python"
fi
if [[ "${AGENT_MANAGER_TOKENFOLD:-true}" != "false" && -x "$TOKENFOLD_PY" ]]; then
  TF_UPSTREAM="${OLLAMA_URL:-http://localhost:11434}"
  # Fixed 2026-08-21: a plain `pip install "${TOKENFOLD_DIR}/core"` (the provisioning
  # step above) never bundles core/assets/tokenizers/*.json -- pyproject.toml's
  # packages.find only discovers the tokenfold* Python package, and this data directory
  # sits OUTSIDE it in the source tree. Confirmed live: every real /api/generate call
  # crashed with a 500 the moment a freshly-provisioned venv tried to load a Qwen
  # tokenizer profile, because the installed copy has no such directory at all.
  # TOKENFOLD_ASSETS_DIR (tokenizers/registry.py, same date) points the running server at
  # the real assets this checkout already has on disk instead -- no copying, no
  # restructuring the vendored snapshot (which would just get overwritten by the next
  # `rsync ... && commit` sync from upstream anyway).
  export TOKENFOLD_ASSETS_DIR="${TOKENFOLD_DIR}/core/assets/tokenizers"
  start_bg "tokenfold" "${PID_DIR}/tokenfold.pid" "${LOG_DIR}/tokenfold.log" \
    "$TOKENFOLD_PY" -m tokenfold.cli serve --port "$TOKENFOLD_PORT" \
    --upstream "${TF_UPSTREAM%/}/v1"
  tf_ok=false
  for i in $(seq 1 20); do
    curl -s -o /dev/null "http://localhost:${TOKENFOLD_PORT}/healthz" && tf_ok=true && break
    sleep 0.25
  done
  if [[ "$tf_ok" == true ]]; then
    export OLLAMA_URL="http://localhost:${TOKENFOLD_PORT}"
    printf '[launch] TokenFold up -- OLLAMA_URL rerouted through http://localhost:%s (upstream %s). Savings: http://localhost:%s/tokenfold/dashboard\n' \
      "$TOKENFOLD_PORT" "$TF_UPSTREAM" "$TOKENFOLD_PORT"
  else
    printf '[launch] TokenFold did not answer /healthz within 5s -- leaving OLLAMA_URL direct (see %s/tokenfold.log)\n' "$LOG_DIR"
  fi
elif [[ "${AGENT_MANAGER_TOKENFOLD:-true}" != "false" ]]; then
  printf '[launch] No usable TokenFold source found (vendor/tokenfold missing?) -- running direct to Ollama.\n'
fi

if [[ "$_REQUIRED_PLUGINS_RC" -ne 0 ]]; then
  printf '[launch] ERROR: required plugins are unmet (see above) -- the pipeline daemons are NOT started. Fix the plugin, then launch again.\n' >&2
elif [[ -n "${AGENT_MANAGER_REPO_ROOT:-}" && -d "${AGENT_MANAGER_REPO_ROOT}" ]]; then
  printf '[launch] Repo root: %s\n' "$AGENT_MANAGER_REPO_ROOT"

  # (2026-09-20: the small qwen2.5:3b utility model this comment describes is gone -- every call now uses this one model; the pre-warm
  # still matters for the first load, and now also fixes the ONE context (gpu-capacity.js PINNED_NUM_CTX) the model is loaded with.)
  # Pre-warm the main local model BEFORE any worker daemon can claim a task (2026-09-07,
  # Grimmethy: "We need to stop the model from being unloaded... The 27b should not be
  # unloaded unless the pipeline is shut down" -- root-caused live). OLLAMA_KEEP_ALIVE=-1
  # already means Ollama never expires a resident model on its own; the real cause of the
  # model "getting unloaded" was LOAD ORDER, not keep-alive -- confirmed live by direct
  # measurement: loading LOCAL_MODEL (qwen3.8:27b, ~17.5GB) fresh into an EMPTY GPU, then
  # loading the small brain_dump_sort utility model (qwen2.5:3b, ~2.7GB) on top, leaves
  # both resident simultaneously (20.2GB of 24.5GB used, ~3.8GB headroom -- confirmed via
  # `ollama ps` and nvidia-smi). But loading them in the OPPOSITE order evicts the small
  # one the moment the big model's own load needs its conservative peak-VRAM safety
  # margin -- and brain_dump_sort is this pipeline's single highest-volume task type (117
  # of 117 tasks completed in one real 5-hour window), so on a cold pipeline start it is
  # very likely to claim first and load the SMALL model into an empty GPU before any real
  # task ever asks for the big one, guaranteeing the big model's own first load evicts it.
  # This blocking pre-warm (a real /api/generate call, not just a HEAD/tags probe -- only
  # a real generate call actually forces Ollama to load tensors, per this session's own
  # measurement showing GET /api/tags never touches the load path at all) forces the
  # canonical LOCAL_MODEL to be the FIRST thing loaded, every single pipeline start,
  # before worker-1/worker-reasoning/reviewer get a chance to claim anything -- eliminating
  # the ordering hazard at its source rather than reacting to it after the fact. Costs
  # real wall-clock time at every launch (measured ~100-115s for a cold load of this
  # model under real memory pressure) -- accepted as a one-time-per-launch cost, not a
  # per-tick one. Best-effort: a failure or timeout here logs a warning and lets the
  # daemons start anyway (today's pre-existing behavior), never blocks launch.sh forever
  # or hard-fails the whole pipeline over a warm-up call.
  if [[ -n "${LOCAL_MODEL:-}" ]] && command -v node >/dev/null 2>&1; then
    printf '[launch] pre-warming local model %s (keeps it loaded first, before any task can evict it) -- this can take ~100s...\n' "$LOCAL_MODEL"
    warm_started_at=$(date +%s)
    if curl -s -m 180 "${OLLAMA_URL:-http://localhost:11434}/api/generate" \
      -d "$(node -e 'const { PINNED_NUM_CTX } = require(process.argv[2]); console.log(JSON.stringify({model: process.argv[1], prompt: "hi", stream: false, keep_alive: -1, options: { num_ctx: PINNED_NUM_CTX }}))' "$LOCAL_MODEL" "${SCRIPT_DIR}/../src/gpu-capacity.js")" \
      -o /dev/null -w '%{http_code}' > /tmp/agent-manager-prewarm-http-code 2>/dev/null; then
      warm_code="$(cat /tmp/agent-manager-prewarm-http-code 2>/dev/null)"
      warm_elapsed=$(( $(date +%s) - warm_started_at ))
      if [[ "$warm_code" == "200" ]]; then
        printf '[launch] local model pre-warm succeeded (HTTP 200, %ss) -- %s is now resident and protected by keep_alive=-1\n' "$warm_elapsed" "$LOCAL_MODEL"
        timeout 10 python3 "${SCRIPT_DIR}/release-model-cache.py" || printf '[launch] model file cache release did not finish; the start goes on\n'
      else
        printf '[launch] local model pre-warm returned HTTP %s after %ss -- continuing anyway, workers will load it lazily on first real use\n' "$warm_code" "$warm_elapsed"
      fi
    else
      printf '[launch] local model pre-warm failed/timed out after 180s -- continuing anyway, workers will load it lazily on first real use\n'
    fi
    rm -f /tmp/agent-manager-prewarm-http-code
  elif [[ -n "${LOCAL_MODEL:-}" ]]; then
    printf '[launch] pre-warm skipped: node not on PATH; local model not pre-warmed\n'
  fi

  bash "${SCRIPT_DIR}/setup-merge-drivers.sh" "$AGENT_MANAGER_REPO_ROOT" >/dev/null 2>&1 || true

  # The apply clone is where agent/triage-queue is rebased (prepareStackedBranch in src/git-runner.js). A clone
  # without the candidates-doc driver silently falls back to a plain text merge and fails the rebase. Idempotent.
  if [[ -z "${AGENT_MANAGER_APPLY_REPO_ROOT:-}" ]]; then
    printf '[launch] WARNING: AGENT_MANAGER_APPLY_REPO_ROOT is unset -- skipping merge-driver registration for the apply clone\n'
  elif ! git -C "$AGENT_MANAGER_APPLY_REPO_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    printf '[launch] WARNING: %s is not a git work tree -- skipping merge-driver registration for the apply clone\n' "$AGENT_MANAGER_APPLY_REPO_ROOT"
  else
    bash "${SCRIPT_DIR}/setup-merge-drivers.sh" "$AGENT_MANAGER_APPLY_REPO_ROOT" >/dev/null 2>&1 \
      || { printf '[launch] ERROR: merge-driver registration failed for the apply clone %s\n' "$AGENT_MANAGER_APPLY_REPO_ROOT"; exit 1; }
  fi

  # One worker lane per GPU, named for the GPU (src/lanes.js is the single definition -- the
  # watchdog's restart rule and the dashboard's expected-lane list read the same module). Every
  # lane claims ANY pending task by priority. taskClasses restricts only lanes that cannot run a
  # source (script lanes must declare one); cloud lanes are never restricted by taskClasses
  # (absent or null = any task source). See docs/agents/lanes.md; there is no reasoning/worker
  # split any more.
  # A lane's own env (e.g. the P40 VM's OLLAMA_URL/LOCAL_MODEL) is scoped to just that child
  # process via `env`, so the other lanes and the reviewer keep talking to the host's Ollama.
  # A remote lane's worker overrides LOCAL_MODEL in its own process; keep the host's model visible to src/lanes.js (capability tiers).
  # Review work: when AGENT_MANAGER_LANE_DOES_REVIEW is exactly 'true', lanes also pick up review work from queue/review/ (src/next-claimable-task.js
  # pickClaimableTasks, and lane_take_review in scripts/agent-manager-common.sh). The switch is off by default. launch.sh does not set
  # AGENT_MANAGER_LANE_DOES_REVIEW itself: it arrives through the set -a sourcing of agent-manager.env at the top of this script.
  export AGENT_MANAGER_HOST_LOCAL_MODEL="${AGENT_MANAGER_HOST_LOCAL_MODEL:-${LOCAL_MODEL:-}}"
  while IFS= read -r lane_id; do
    [[ -n "$lane_id" ]] || continue
    mapfile -t lane_env < <(node "${SCRIPT_DIR}/../src/lanes.js" --env "$lane_id")
    node "$REPO_DIR/src/node-loaded-sha.js" write "$lane_id" || true
    start_bg "$lane_id" "${PID_DIR}/${lane_id}.pid" "${LOG_DIR}/${lane_id}.log" \
      env ${lane_env[@]+"${lane_env[@]}"} \
      bash "${SCRIPT_DIR}/local-worker.sh" "$lane_id"
  done < <(node "${SCRIPT_DIR}/../src/lanes.js" --ids)

  start_bg "review-runner" "${PID_DIR}/review-runner.pid" "${LOG_DIR}/review-runner.log" \
    bash "${SCRIPT_DIR}/review-runner.sh" reviewer

  # Extra review daemons: one per lane that opted in (src/lanes.js `reviewer`; the legacy P40 lane reads AGENT_MANAGER_P40_REVIEWER=true). Each runs with
  # its lane's own Ollama env so its three votes go to THAT GPU, and claims items from queue/review/ per item (review-runner.sh), so two daemons never
  # review the same task.
  while read -r reviewer_id reviewer_lane; do
    [[ -n "$reviewer_id" ]] || continue
    mapfile -t reviewer_env < <(node "${SCRIPT_DIR}/../src/lanes.js" --env "$reviewer_lane")
    start_bg "$reviewer_id" "${PID_DIR}/review-runner-${reviewer_id#reviewer-}.pid" "${LOG_DIR}/${reviewer_id}.log" \
      env ${reviewer_env[@]+"${reviewer_env[@]}"} \
      bash "${SCRIPT_DIR}/review-runner.sh" "$reviewer_id"
  done < <(node "${SCRIPT_DIR}/../src/lanes.js" --reviewers)

  # The queue watchdog runs as a systemd user service when one exists (restarted after an unexpected end); otherwise scripts/watchdog-service.sh starts it the old way and logs that.
  bash "${SCRIPT_DIR}/watchdog-service.sh" start

  # Queue watcher (src/queue-watch.js): an fs.watch on queue/pending that rings the doorbell an idle lane waits on, so a new task wakes it in about a second instead of at the next poll.
  # Same pid-file guard as the other instances. It takes the project root as its argument, which is where queue/pending lives.
  start_bg "queue-watch" "${PID_DIR}/queue-watch.pid" "${LOG_DIR}/queue-watch.log" \
    node "${SCRIPT_DIR}/queue-watch.js" "$AGENT_MANAGER_REPO_ROOT"

  # Ollama proxy (observe mode only: a streaming pass-through on a spare port, src/ollama-proxy.js). Same pid-file guard as the other instances; it never queues or rejects a call.
  start_bg "ollama-proxy" "${PID_DIR}/ollama-proxy.pid" "${LOG_DIR}/ollama-proxy.log" \
    node "${REPO_DIR}/src/ollama-proxy.js"

  # --- blocked-retry drain (begin) ---
  # The per-project drain for blocked-task retries (src/blocked-retry-trigger.js), started the same way the singleton daemons are: start_singleton_bg takes a
  # non-blocking flock on a lock in the instances dir, so a second launch exits at once and never starts a second drain. The drain runs the run command with sh -c
  # in each project's own repo, so AGENT_MANAGER_BLOCKED_RETRY_CMD is the ABSOLUTE path to reject-retry-check.js (the same script pool-sweeps.sh runs).
  source "${SCRIPT_DIR}/lib/start-singleton-bg.sh"
  if [[ -n "${AGENT_MANAGER_PIPELINE_DIR:-}" ]]; then
    BLOCKED_RETRY_INSTANCES_DIR="${AGENT_MANAGER_PIPELINE_DIR}/instances"
    mkdir -p "$BLOCKED_RETRY_INSTANCES_DIR" 2>/dev/null || true
    start_singleton_bg "${BLOCKED_RETRY_INSTANCES_DIR}/blocked-retry-drain.lock" "${LOG_DIR}/blocked-retry-drain.log" \
      env AGENT_MANAGER_BLOCKED_RETRY_CMD="node ${REPO_DIR}/src/reject-retry-check.js" \
      node "${REPO_DIR}/src/blocked-retry-trigger.js" --drain "${AGENT_MANAGER_PIPELINE_DIR}" "${BLOCKED_RETRY_INSTANCES_DIR}"
    printf '[launch] blocked-retry drain start requested (lock: %s/blocked-retry-drain.lock)\n' "$BLOCKED_RETRY_INSTANCES_DIR"
  fi
  # --- blocked-retry drain (end) ---

  # --- plugin trigger pass (begin) ---
  # A start is the event that brings the plugin drains back (the verifier, Needs-Work worker, checker, merger, hub worker and the rest). A stop ends them, and each one is
  # started again only by its plugin trigger script, which until 2026-11-29 only the watchdog tick ran, far down the tick after its slow sweeps: after a start or a project
  # switch nothing was verified, judged or merged for 40 minutes or more (2026-11-29: stopped 05:35 UTC, no drain at 06:13; again at 22:18, none at 22:27). So the launch runs
  # the same helper the watchdog runs (scripts/run-plugin-watchdog-scripts.sh) ONCE, here, after the pipeline-stopped marker is gone. Detached with its own log: the launch does
  # not wait for it and a slow or failing trigger cannot fail the launch. No lock on purpose: the drains the triggers start are detached children that would inherit a lock's
  # file descriptor and keep it held for as long as they live, and a second pass is harmless (every trigger takes its own lock). The watchdog still runs the helper every
  # tick. AGENT_MANAGER_PLUGIN_WATCHDOG_SCRIPTS=off skips this as it skips the watchdog's call.
  if [[ "${AGENT_MANAGER_PLUGIN_WATCHDOG_SCRIPTS:-on}" == "off" ]]; then
    printf '[launch] plugin trigger pass skipped (AGENT_MANAGER_PLUGIN_WATCHDOG_SCRIPTS=off)\n'
  else
    ( HOME_LOGS="${HOME_LOGS:-$LOG_DIR}" PACKAGE_SRC_DIR="${SCRIPT_DIR}/../src" bash "${SCRIPT_DIR}/run-plugin-watchdog-scripts.sh" \
        >>"${LOG_DIR}/launch-plugin-trigger-pass.log" 2>&1 </dev/null & ) >/dev/null 2>&1
    printf '[launch] plugin trigger pass started (log: %s)\n' "${LOG_DIR}/launch-plugin-trigger-pass.log"
  fi
  # --- plugin trigger pass (end) ---

  if [[ "${AGENT_MANAGER_INCLUDE_APPLY:-false}" == "true" ]]; then
    # apply-task.sh is a deliberate single-shot pass (see its own header comment) -- not a
    # port of apply-runner.ps1's continuous daemon (no heartbeats/arch-discovery id
    # repair/community-coverage bookkeeping). This just re-runs that single pass on a
    # fixed interval so approved tasks still get picked up automatically while the rest of
    # the pipeline runs. If you need apply-runner.ps1's extra machinery, that's still a gap.
    apply_pidfile="${PID_DIR}/apply-task-loop.pid"
    if is_running "$apply_pidfile"; then
      printf '[launch] apply-task loop already running (pid %s) -- skipping.\n' "$(cat "$apply_pidfile")"
    else
      # scripts/apply-loop.sh (2026-09-20): the same fixed-interval pass, plus a pass per pool project with approved tasks waiting (idle-pool borrowing).
      bash "${SCRIPT_DIR}/apply-loop.sh" > "${LOG_DIR}/apply-task-loop.log" 2>&1 &
      echo $! > "$apply_pidfile"
      printf '[launch] started apply-task loop (pid %s), logging to %s\n' "$!" "${LOG_DIR}/apply-task-loop.log"
    fi
  else
    printf '[launch] AGENT_MANAGER_INCLUDE_APPLY is not "true" -- skipping the apply loop (safe default: nothing will touch git).\n'
  fi
else
  printf '[launch] No project configured yet (or AGENT_MANAGER_REPO_ROOT does not exist) -- skipping the pipeline daemons.\n'
  printf '[launch] Once the dashboard opens, go to the Project tab and click Start Pipeline.\n'
fi

DASHBOARD_PIDFILE="${PID_DIR}/dashboard.pid"
if is_running "$DASHBOARD_PIDFILE"; then
  printf '[launch] dashboard already running (pid %s).\n' "$(cat "$DASHBOARD_PIDFILE")"
else
  VENV_PY="${REPO_DIR}/.venv/bin/python"
  if [[ ! -x "$VENV_PY" ]]; then
    printf '[launch] Cannot start dashboard: %s not found. Run: python3 -m venv .venv && .venv/bin/pip install -r python/requirements.txt\n' "$VENV_PY" >&2
  else
    nohup "$VENV_PY" "${REPO_DIR}/python/dashboard/app.py" > "${LOG_DIR}/dashboard.log" 2>&1 &
    echo $! > "$DASHBOARD_PIDFILE"
    printf '[launch] dashboard starting (pid %s) -- http://localhost:%s\n' "$!" "$AGENT_MANAGER_DASHBOARD_PORT"
  fi
fi

URL="http://localhost:${AGENT_MANAGER_DASHBOARD_PORT}"
for i in $(seq 1 20); do
  curl -s -o /dev/null "$URL" && break
  sleep 0.5
done

# 2026-08-24 (Grimmethy: dashboard kept opening unexplained new Brave tabs) -- this used
# to default to OPEN, suppressed only by an explicit --no-browser that only app.py's own
# internal call site (the Start Pipeline button) ever passed. Traced live: Claude's
# agentic adhoc drafts run the real Claude Code CLI with genuine Bash access against this
# repo (see claude-client.js/adhoc-agentic-draft.js) -- a completely reasonable
# verification step like `./scripts/launch.sh` to check the dashboard still starts after a
# change inherited the old default and popped a real browser tab as a side effect, with no
# human anywhere near a button. Flipped: silent by default, opening now requires an
# explicit --open-browser opt-in that only a real top-level manual launch passes. This is
# the safer failure mode for an unknown/future caller (agentic or otherwise) -- forgetting
# the new flag means no browser tab, not a surprise one.
if [[ "${1:-}" == "--open-browser" ]]; then
  xdg-open "$URL" >/dev/null 2>&1 &
fi

printf '[launch] done. Stop everything with: %s/stop.sh\n' "$SCRIPT_DIR"
exit "$_REQUIRED_PLUGINS_RC"
