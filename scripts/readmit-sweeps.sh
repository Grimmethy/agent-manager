#!/usr/bin/env bash
# readmit-sweeps.sh -- the branch-conflict and branch-defect re-admission sweeps, for the active project and (when AGENT_MANAGER_SWEEP_POOL is true) for every
# pool project. It takes over the two inline active-project blocks and the pool loop of queue-watcher.sh, so the watchdog's tick calls one script.
# Nothing waits here: the caller runs it detached under start_singleton_bg, which holds the single-instance lock.
# Each project is gated once by src/sweep-gate.js (fails open). The kill switches AGENT_MANAGER_CONFLICT_READMIT and AGENT_MANAGER_DEFECT_READMIT are read
# by the sweeps themselves, so this script never looks at them.
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_SRC_DIR="${PACKAGE_SRC_DIR:-${SCRIPT_DIR}/../src}"
PIPELINE_DIR="${AGENT_MANAGER_PIPELINE_DIR:-${AGENT_MANAGER_REPO_ROOT:-}}"
if [[ -z "$PIPELINE_DIR" ]]; then
  printf '[readmit-sweeps] ERROR: AGENT_MANAGER_PIPELINE_DIR (or AGENT_MANAGER_REPO_ROOT) is not set\n' >&2
  exit 64
fi

source "${SCRIPT_DIR}/agent-manager-common.sh"   # sweep_gate_skips

# The home instances folder every borrowed sweep shares (locks, tickets, heartbeats). An absolute AGENT_MANAGER_INSTANCES_DIR wins. A relative one is refused
# (prints nothing), so its pool projects are skipped rather than given a stray folder. Otherwise it is <pipeline>/instances, made absolute.
home_instances() {
  local override="${AGENT_MANAGER_INSTANCES_DIR:-}" base
  if [[ -n "$override" ]]; then
    [[ "$override" == /* ]] && printf '%s\n' "$override"
    return 0
  fi
  base="$(realpath -m -- "$PIPELINE_DIR" 2>/dev/null)" || return 0
  [[ -n "$base" ]] && printf '%s/instances\n' "$base"
  return 0
}
HOME_INSTANCES="$(home_instances)"

# run_pair <project-pipeline-dir> [ENV=VALUE ...] -- conflict sweep, then defect sweep, each with its own exit code; a failed one does not stop the next.
run_pair() {
  local pipe="$1" sweep start end rc out
  for sweep in branch-conflict-readmit-sweep.js branch-defect-readmit-sweep.js; do
    start="$(date +%s)"
    out="$(env "${@:2}" node "${PACKAGE_SRC_DIR}/${sweep}" </dev/null)"
    rc=$?
    end="$(date +%s)"
    printf '[readmit-sweeps] %s %s exit=%s took=%ss %s\n' "$pipe" "${sweep%.js}" "$rc" "$((end - start))" "$(printf '%s\n' "$out" | head -n 1)"
  done
}

# Active project: the gate is asked ONCE. It stores the new signature when it answers run, so a second question would answer skip.
if sweep_gate_skips project "$PIPELINE_DIR"; then
  printf '[readmit-sweeps] %s skipped: nothing changed\n' "$PIPELINE_DIR"
else
  run_pair "$PIPELINE_DIR"
fi

# Pool projects. A list that is empty or unreadable leaves the active project swept above and nothing else.
if [[ "${AGENT_MANAGER_SWEEP_POOL:-true}" == "true" ]]; then
  mapfile -t _pool_pipes < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --all 2>/dev/null)
  for _pipe in "${_pool_pipes[@]}"; do
    [[ -n "$_pipe" ]] || continue
    if sweep_gate_skips project "$_pipe"; then continue; fi
    if [[ -z "$HOME_INSTANCES" ]]; then
      printf '[readmit-sweeps] %s skipped: no home instances folder\n' "$_pipe"
      continue
    fi
    mapfile -t _env < <(node "${PACKAGE_SRC_DIR}/pool-projects.js" --env-args "$_pipe" "$HOME_INSTANCES" 2>/dev/null)
    if (( ${#_env[@]} == 0 )); then
      printf '[readmit-sweeps] %s skipped: no env args\n' "$_pipe"
      continue
    fi
    run_pair "$_pipe" "${_env[@]}"
  done
fi

exit 0
