#!/usr/bin/env bash
# Single-shot applier: runs src/apply-task.js once against every task currently sitting in
# queue/approved/, then files each result into queue/done/ or queue/blocked/ so it isn't
# re-applied on the next run. This is NOT a port of src/apply-runner.ps1 -- it skips that
# script's extra machinery (heartbeats, arch-discovery id repair, community-coverage
# bookkeeping) and just does the mechanical "apply what's approved, once" pass. Run it
# again (e.g. from the desktop shortcut) whenever you want to pick up newly-approved tasks.
set -u

# Same guard as orc-common.sh (see its own header) -- this script isn't one of the three
# daemons that source it, but has the identical "node -e ... console.log(<number>)"
# pattern feeding a bash numeric test, so it's just as exposed to an inherited
# FORCE_COLOR breaking that test with stray ANSI codes.
export NO_COLOR=1
export FORCE_COLOR=0

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# orc-common.sh requires these already exported; this script instead reads them straight out
# of agent-manager.env itself (same file launch.bat / the dashboard read), since it should
# also work as a one-off invocation with no daemon already running to have set them.
ENV_FILE="${REPO_DIR}/agent-manager.env"
# A BORROWED pass (docs/design-notes/idle-pool-borrowing.md, scripts/apply-loop.sh) runs under another suite project's env. The env file below describes the
# ACTIVE project, so sourcing it would silently point this pass back at the active project's queue and repo. Remember the project-scoped values
# (including "unset": a project without an applyRepoRoot / grepDirs must not inherit the active project's) and restore them after the source.
declare -A _pool_saved=()
_pool_keys=(AGENT_MANAGER_REPO_ROOT AGENT_MANAGER_PIPELINE_DIR AGENT_MANAGER_DOMAINS_PATH AGENT_MANAGER_APPLY_REPO_ROOT AGENT_MANAGER_APPLY_MODE AGENT_MANAGER_APPLY_WORKDIR AGENT_MANAGER_GREP_DIRS AGENT_MANAGER_INSTANCES_DIR)
if [[ -n "${AGENT_MANAGER_BORROWING_FROM:-}" ]]; then
  for _k in "${_pool_keys[@]}"; do
    if [[ -v "$_k" ]]; then _pool_saved[$_k]="${!_k}"; else _pool_saved[$_k]="__UNSET__"; fi
  done
fi
if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi
if [[ -n "${AGENT_MANAGER_BORROWING_FROM:-}" ]]; then
  for _k in "${_pool_keys[@]}"; do
    if [[ "${_pool_saved[$_k]}" == "__UNSET__" ]]; then unset "$_k"; else export "$_k=${_pool_saved[$_k]}"; fi
  done
fi

if [[ -z "${AGENT_MANAGER_REPO_ROOT:-}" ]]; then
  printf '[apply-task] ERROR: AGENT_MANAGER_REPO_ROOT is not set (no project configured yet -- set one via the dashboard'"'"'s Project tab, or fill in %s).\n' "$ENV_FILE" >&2
  exit 64
fi

# A stale AGENT_MANAGER_APPLY_REPO_ROOT (the apply clone was deleted but the env file still names it) must fail loudly here, not
# silently route later into a confusing git apply error. No fallback to AGENT_MANAGER_REPO_ROOT: that would hide the bad value.
if [[ -n "${AGENT_MANAGER_APPLY_REPO_ROOT:-}" && ! -d "$AGENT_MANAGER_APPLY_REPO_ROOT" ]]; then
  printf '[apply-task] ERROR: AGENT_MANAGER_APPLY_REPO_ROOT=%s (from %s) is not a directory -- the apply clone may have been deleted; update the env file.\n' "$AGENT_MANAGER_APPLY_REPO_ROOT" "$ENV_FILE" >&2
  exit 64
fi

# Dirty-clone quarantine (2026-11-25): the apply clone used to refuse outright when the
# working tree had uncommitted changes, parking every approved task in queue/blocked/ with
# no path back until a human noticed. Now we stash the dirty state under a recognisable
# label, log the quarantine, and let the apply continue on a clean tree (tracked changes only: untracked files stay in place). The stash is
# recoverable (`git stash list` shows the entry, `git stash pop` restores it) and never
# discards anything -- a true reset would be reckless against someone's in-progress edits.
# Only applies to the dedicated apply clone (AGENT_MANAGER_APPLY_REPO_ROOT when set, else
# AGENT_MANAGER_REPO_ROOT); the live project repo is left untouched because its dirt is
# the operator's to manage, not ours.
APPLY_REPO="${AGENT_MANAGER_APPLY_REPO_ROOT:-$AGENT_MANAGER_REPO_ROOT}"
quarantine_dirty_clone() {
  local repo="$1"
  if [[ ! -d "$repo/.git" ]]; then
    printf '[apply-task] skip dirty-clone quarantine: %s is not a git repo\n' "$repo" >&2
    return 0
  fi
  local status
  status="$(git -C "$repo" status --porcelain --untracked-files=normal 2>/dev/null)" || return 0
  if [[ -z "$status" ]]; then
    return 0  # clean, nothing to do
  fi
  # 2026-12-15 (owner decision): untracked files are NEVER stashed. An app that keeps its own content as untracked
  # files in its checkout (AuthorForge books, 2026-12-09) had them swept into a stash and looked lost for five days.
  # Only tracked changes are stashed; untracked files stay exactly where they are, and the notice below says so.
  local untracked tracked
  untracked="$(printf '%s\n' "$status" | grep -c '^??')"
  tracked="$(printf '%s\n' "$status" | grep -vc '^??')"
  if [[ "$untracked" -gt 0 ]]; then
    printf '[apply-task] quarantine: %s untracked path element(s) in %s left in place (not stashed, nothing moved); the owner decides about them:\n' "$untracked" "$repo" >&2
    printf '%s\n' "$status" | grep '^??' | head -20 | sed 's/^/[apply-task]   /' >&2
  fi
  if [[ "$tracked" -eq 0 ]]; then
    return 0  # only untracked files: nothing to stash
  fi
  local stash_msg="agent-manager dirty-apply-clone quarantine $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '[apply-task] quarantine: stashing %s tracked change(s) in %s as %s\n' "$tracked" "$repo" "$stash_msg" >&2
  if git -C "$repo" stash push -m "$stash_msg" >/dev/null 2>&1; then
    printf '[apply-task] quarantine: tracked changes stashed (git stash pop restores them), stash ref: %s\n' "$stash_msg" >&2
  else
    printf '[apply-task] quarantine: git stash push failed, leaving dirty state in place\n' >&2
  fi
}
quarantine_dirty_clone "$APPLY_REPO"

# Task-move lock (2026-09-27): every mv below used to be completely unguarded -- no check
# for whether another process (reject-retry-check.js's watchdog sweep, or a second
# apply-task.sh invocation racing this same file) is touching the same task id at the same
# moment. This script was documented as intentionally NOT sourcing agent-manager-common.sh
# (see its own original header note) to stay a dependency-free, no-daemon-required
# one-off -- that tradeoff is deliberately given up here so its moves can join the SAME
# real flock(2) mutex reject-retry-check.js now uses (src/single-flight-lock.js's
# taskMoveLockKey, key = "move.<task id>"), matching orc-common.sh's own variable setup
# exactly so both sides resolve to the identical lockfile path (see
# single-flight-lock.test.js's cross-language parity test).
PIPELINE_DIR="${AGENT_MANAGER_PIPELINE_DIR:-$AGENT_MANAGER_REPO_ROOT}"
INSTANCES_DIR="${AGENT_MANAGER_INSTANCES_DIR:-${PIPELINE_DIR}/instances}"
PACKAGE_SRC_DIR="${SCRIPT_DIR}/../src"
TEMP_DIR="${TEMP_DIR:-${TMPDIR:-/tmp}}"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/agent-manager-common.sh"

# Acquire the task-move lock, run the mv, always release -- even if the acquire itself
# times out (SINGLE_FLIGHT_LOCK_TIMEOUT_SECS, default 600s). Fails OPEN on a lock timeout
# (logs a warning, still moves the file) rather than silently dropping a task's result --
# losing a completed apply is a worse outcome than the rare race the lock exists to guard
# against not being caught on that one tick.
move_task_file_locked() {
  local tid="$1" src="$2" dst="$3"
  if acquire_single_flight_lock "move.${tid}" "skip"; then
    mv "$src" "$dst"
    release_single_flight_lock
  else
    printf '[apply-task] %s: task-move lock timed out -- moving %s -> %s WITHOUT the lock\n' "$tid" "$src" "$dst" >&2
    mv "$src" "$dst"
  fi
}

# claim_done_task <task id> <source> <done dst>: the record claim for queue/done. Runs scripts/apply-claim.js (placeNoClobber, so two
# applies of one record leave one copy in done/). Returns 0 only when this run won the claim; a loser (already-claimed) or an error
# returns 1 and the caller must not run its follow-on work (hub refresh, applied line).
claim_done_task() {
  local tid="$1" src="$2" dst="$3" rc=0
  node "${REPO_DIR}/scripts/apply-claim.js" "$src" "$dst" >/dev/null || rc=$?
  if (( rc == 0 )); then return 0; fi
  if (( rc == 3 )); then
    printf '[apply-task] %s: already claimed by another apply -- not moved\n' "$tid" >&2
  else
    printf '[apply-task] %s: done claim failed (exit %s) -- not moved\n' "$tid" "$rc" >&2
  fi
  return 1
}

# The task id is the record's own `id` field, never its file name: a record can sit in
# approved/ under any name (e.g. zz.task.json), and done/blocked/awaiting-confirm/coordinating
# must file it as <id>.json or the coordinator sweep (findTaskRecordById) never finds it.
# Falls back to the basename only when `id` is missing, not a string, or not a safe path segment.
resolve_task_id() {
  local f="$1" base id
  base="$(basename "$f" .json)"
  id="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(typeof o.id==="string"&&o.id.trim()!=="")process.stdout.write(o.id.trim())}catch(e){}' "$f" 2>/dev/null)"
  if [[ -z "$id" ]]; then
    printf '%s' "$base"
  elif [[ ! "$id" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
    printf '[apply-task] record file name '\''%s'\'' has unsafe task id '\''%s'\'': filing under the file name\n' "$base" "$id" >&2
    printf '%s' "$base"
  else
    printf '%s' "$id"
  fi
}

# Prints the one-line notice when a record's file name and its task id disagree.
report_id_mismatch() {
  local base
  base="$(basename "$1" .json)"
  if [[ "$base" != "$2" ]]; then
    printf '[apply-task] record file name '\''%s'\'' differs from task id '\''%s'\'': filed as %s.json\n' "$base" "$2" "$2" >&2
  fi
}

# Mutex: refuse to run if another apply-task.sh is already mid-apply. Confirmed live
# 2026-08-17 (investigating a real queue/blocked/ backlog): every single apply-failed task
# there showed the same symptom -- `git index.lock: File exists`, `fatal: branch 'agent/...'
# already exists`, or a failed auto-stash -- and EVERY one of those already had a
# successful queue/done/ copy of the same task id sitting right next to it. That's the
# unmistakable signature of two apply-task.sh runs racing on the SAME shared git working
# tree: one wins and reaches done/, the other trips over the first one's still-open
# branch/index and gets misfiled into blocked/ as a "failure" that never actually was one.
# This script's own header already documents manual re-runs (desktop shortcut) as expected
# usage ALONGSIDE the launch.sh apply-task-loop daemon calling it every 30s -- exactly the
# two callers that can race. flock on a fixed, well-known lockfile (not scoped to this
# project's own pipelineDir, since the race is about the underlying git checkout /
# ~/.local/state pidfile convention, not per-project state) makes a second concurrent run
# exit immediately instead of fighting the first one for the same branch/index -- same
# non-fatal-skip convention as everything else in this pipeline (this is a normal outcome
# on a busy tick, not an error). The directory is AGENT_MANAGER_LOCK_DIR when set (non-empty),
# else ~/.local/state/agent-manager/locks -- the same variable and default the Python apply lock reads,
# so both sides lock the same file.
LOCK_DIR="${AGENT_MANAGER_LOCK_DIR:-${HOME}/.local/state/agent-manager/locks}"
mkdir -p "$LOCK_DIR"
exec 9>"${LOCK_DIR}/apply-task.lock"
if ! flock -n 9; then
  printf '[apply-task] another apply-task run is already in progress -- skipping this tick.\n'
  exit 0
fi

PIPELINE_DIR="${AGENT_MANAGER_PIPELINE_DIR:-$AGENT_MANAGER_REPO_ROOT}"
QUEUE_DIR="${PIPELINE_DIR}/queue"
APPROVED_DIR="${QUEUE_DIR}/approved"
DONE_DIR="${QUEUE_DIR}/done"
BLOCKED_DIR="${QUEUE_DIR}/blocked"
AWAITING_CONFIRM_DIR="${QUEUE_DIR}/awaiting-confirm"
COORDINATING_DIR="${QUEUE_DIR}/coordinating"

if [[ ! -d "$APPROVED_DIR" ]]; then
  printf '[apply-task] nothing to do: %s does not exist yet.\n' "$APPROVED_DIR"
  exit 0
fi

shopt -s nullglob
files=("$APPROVED_DIR"/*.json)
shopt -u nullglob

# Premium-only borrowed pass (2026-10-18, premium reach -- src/pool-projects.js header): apply-loop.sh runs this under a registered project
# that is NOT in the pool only for its premium approved tasks, so that project's regular approved work is never applied while another project
# is selected. Keeps the order; the empty check below then reports "nothing to do".
if [[ "${AGENT_MANAGER_APPLY_PREMIUM_ONLY:-}" == "true" && -n "${AGENT_MANAGER_BORROWING_FROM:-}" && ${#files[@]} -gt 0 ]]; then
  _all_count=${#files[@]}
  mapfile -t files < <(printf '%s\n' "${files[@]}" | node -e 'const fs=require("fs");for(const p of fs.readFileSync(0,"utf8").split("\n")){if(!p)continue;try{if(JSON.parse(fs.readFileSync(p,"utf8")).premiumPriority===true)console.log(p)}catch(e){}}' 2>/dev/null)
  printf '[apply-task] premium-only pass: %s of %s approved task(s) are premium\n' "${#files[@]}" "$_all_count"
fi

if [[ ${#files[@]} -eq 0 ]]; then
  printf '[apply-task] nothing to do: no approved tasks in %s.\n' "$APPROVED_DIR"
  exit 0
fi

# Critical-first (FF-19): critical records are applied before the rest; with nothing critical the order is unchanged.
# src/apply-order.js reads the critical list through src/critical-state.js. If it fails, the filename order is kept.
if [[ ${#files[@]} -gt 1 ]]; then
  ordered_files="$(node "${REPO_DIR}/src/apply-order.js" --order "${files[@]}")" || ordered_files=""
  if [[ -n "$ordered_files" ]]; then
    mapfile -t files <<< "$ordered_files"
  fi
fi

mkdir -p "$DONE_DIR" "$BLOCKED_DIR" "$AWAITING_CONFIRM_DIR" "$COORDINATING_DIR"

# 2026-09-18 (brain-dump bd-1789602146764): defense-in-depth backstop, on top of the real
# fix (src/apply-task.js now catches applyTask()/applyDirectToMainBatch() throwing and
# still records a real blockedReason via recordApplyOutcome before this script ever gets
# to move anything). This exists for the one class of failure no try/catch in apply-task.js
# can ever survive -- the node process getting SIGKILL'd (OOM, a watchdog force-kill) mid-
# apply, which leaves $result empty with no chance for apply-task.js to write anything at
# all, JS-side fix included. Confirmed live before the JS-side fix landed: 3 real tasks
# reached queue/blocked/ with status:'approved', no blockedReason, no blockedStage, and no
# history event explaining why -- invisible to blocked-drain.js's signature matching, a
# human triaging the dashboard, and task-log-reconcile.js's terminal-disposition sweep
# alike. Called right before every mv into $BLOCKED_DIR below; a task that already has a
# real blockedReason (the normal case) is left untouched.
#
# 2026-11-13: extended to also capture the node process's stderr (last 40 lines, trimmed
# to 1500 chars) and classify the failure as transient (git timeout) vs non-transient
# (TypeError/ReferenceError/Cannot find module/Error: at the top level). Non-transient
# failures get the captured stderr as blockedReason (with the exception line first) and an
# apply-failed history entry; transient failures keep the old generic text. A record whose
# apply failed for a non-transient reason is NOT requeued to queue/pending -- it goes to
# queue/blocked with the real reason so a human can triage it instead of the task being
# silently swallowed and re-applied in an infinite loop.
ensure_blocked_reason() {
  local task_path="$1" fallback_note="${2:-}" stderr_capture="${3:-}"
  local exit_status="${APPLY_EXIT_STATUS:-1}" filtered_stderr="" no_text_reason=""
  # Drop git housekeeping notices (auto-gc, gc.log) so they never become the stored blockedReason.
  filtered_stderr="$(printf '%s\n' "$stderr_capture" | grep -v -E 'Auto packing the repository|git help gc|gc\.log' || true)"
  if [[ -z "${filtered_stderr//[[:space:]]/}" ]]; then
    filtered_stderr=""
    no_text_reason="apply failed with no error text (exit code ${exit_status})"
  fi
  node -e '
    const fs = require("fs");
    const [p, fallback, stderr, noText, rawStderr] = process.argv.slice(1);
    try {
      const task = JSON.parse(fs.readFileSync(p, "utf8"));
      if (task.blockedReason) process.exit(0); // already has a real reason -- nothing to backstop
      let reason;
      const hasStderr = stderr && stderr.trim().length > 0;
      if (hasStderr) {
        // Capture last 40 lines of stderr, trimmed to 1500 chars
        const lines = stderr.trim().split("\n").slice(-40).join("\n");
        const trimmed = lines.length > 1500 ? lines.slice(0, 1500) + "..." : lines;
        // Check if this is a transient git timeout (keep old behaviour for these)
        const isTransient = /fatal: unable to access.*timed out|fatal: index pack exited with fatal signal|git timeout|Could not read from remote repository.*Connection timed out|ssh: connect to host.*Operation timed out/i.test(rawStderr || stderr);
        if (isTransient) {
          reason = `apply-task.sh backstop: transient git timeout -- ${trimmed}`;
        } else {
          // Non-transient: extract the first exception/error line and put it first
          const errorLines = stderr.trim().split("\n");
          let exceptionLine = "";
          for (const line of errorLines) {
            if (/^TypeError:|^ReferenceError:|^Error:|^Cannot find module|^SyntaxError:/.test(line)) {
              exceptionLine = line;
              break;
            }
          }
          if (exceptionLine) {
            reason = `apply-task.sh captured stderr (non-transient failure):\n${exceptionLine}\n\n${trimmed}`;
          } else {
            reason = `apply-task.sh backstop: no blockedReason was ever recorded for this failure (likely a SIGKILL mid-apply) -- stderr:\n${trimmed}`;
          }
        }
      } else {
        reason = "apply-task.sh backstop: no blockedReason was ever recorded for this failure (likely a SIGKILL mid-apply) and no output was captured either -- check apply-task.log around this task'\''s timestamp for the real cause.";
      }
      if (!hasStderr && noText) reason = noText;
      task.blockedReason = reason;
      task.blockedStage = task.blockedStage || "apply";
      task.history = Array.isArray(task.history) ? task.history : [];
      task.history.push({ stage: "blocked", at: new Date().toISOString(), detail: reason });
      // Mark as apply-failed for traceability
      task.history.push({ stage: "apply-failed", at: new Date().toISOString(), detail: reason });
      fs.writeFileSync(p, JSON.stringify(task, null, 2));
    } catch (e) { /* best-effort -- never block the real mv on this backstop */ }
  ' "$task_path" "$fallback_note" "$filtered_stderr" "$no_text_reason" "$stderr_capture" 2>/dev/null || true
}

# Split approved tasks into directToMain triage tasks (candidate-doc appends -- batchable
# into ONE commit+push) and everything else (per-task apply to an agent/<id> branch).
# Without this, a backlog of N reviewed triage tasks becomes N tiny commits pushed to main
# one at a time (each forced to push because an unpushed commit ahead of origin is wiped by
# the next task's resetToMain). See apply-task.js applyDirectToMainBatch.
partition="$(node "${REPO_DIR}/src/apply-task.js" --partition "${files[@]}")"
mapfile -t direct_files < <(printf '%s' "$partition" | node -e 'try{JSON.parse(require("fs").readFileSync(0,"utf8")).direct.forEach((f)=>console.log(f))}catch(e){}')
mapfile -t other_files  < <(printf '%s' "$partition" | node -e 'try{JSON.parse(require("fs").readFileSync(0,"utf8")).other.forEach((f)=>console.log(f))}catch(e){}')

# If --partition itself failed (empty output / both arrays empty despite having files),
# fall back to treating everything as individual -- never silently skip approved work.
if [[ ${#direct_files[@]} -eq 0 && ${#other_files[@]} -eq 0 ]]; then
  other_files=("${files[@]}")
fi

if [[ ${#direct_files[@]} -gt 0 ]]; then
  printf '[apply-task] batching %s directToMain triage task(s) into one commit...\n' "${#direct_files[@]}"
  # Capture stderr separately so we can record it in blockedReason on failure
  batch_result="$(node "${REPO_DIR}/src/apply-task.js" --batch "${direct_files[@]}" 2>"${TEMP_DIR}/apply-stderr-${$}.tmp")"
  APPLY_EXIT_STATUS=$?
  batch_stderr="$(cat "${TEMP_DIR}/apply-stderr-${$}.tmp")"
  rm -f "${TEMP_DIR}/apply-stderr-${$}.tmp"
  # One TSV line per task: <path>\t<succeeded 1|0>\t<needsConfirmation 1|0>\t<coordinating 1|0>\t<note>
  # needsConfirmation / coordinating are checked BEFORE succeeded, exactly like the per-task
  # path below: a directToMain source (pipeline_forensics) whose apply returns
  # { succeeded:false, needsConfirmation:true } is a hold for a human, NOT a failure --
  # routing it to blocked/ buries the ranked root-cause report where nobody confirms it
  # (confirmed live 2026-09-01). `coordinating` is defensive-only here -- adhoc decompose
  # never takes the directToMain batch path -- but the precedence must match.
  printf '%s' "$batch_result" | node -e '
    try {
      const o = JSON.parse(require("fs").readFileSync(0, "utf8"));
      for (const r of (o.results || [])) {
        console.log([r.path, r.succeeded ? "1" : "0", r.needsConfirmation ? "1" : "0", r.coordinating ? "1" : "0", String(r.doneMarker || r.reason || "").replace(/\s+/g, " ")].join("\t"));
      }
    } catch (e) { /* handled below: any direct_file not printed stays in approved/ for next tick */ }
  ' | while IFS=$'\t' read -r bpath bok bneedsconfirm bcoordinating bnote; do
      [[ -z "$bpath" ]] && continue
      btid="$(resolve_task_id "$bpath")"
      report_id_mismatch "$bpath" "$btid"
      # Transient remote failure (apply-task.js recordApplyOutcome -> status 'retryable'): leave the file in approved/
      # so the next apply run retries it. Not moved to blocked/, and no backstop reason is written.
      if [[ "$(node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).status==="retryable"?"1":"0")}catch(e){process.stdout.write("0")}' "$bpath")" == "1" ]]; then
        printf '[apply-task] %s: remote unreachable, left in approved/ for retry -- %s\n' "$btid" "$bnote" >&2
        continue
      fi
      if [[ "$bcoordinating" == "1" ]]; then
        move_task_file_locked "$btid" "$bpath" "${COORDINATING_DIR}/${btid}.json"
        printf '[apply-task] %s: coordinating sub-tasks (triage batch) -- %s\n' "$btid" "$bnote"
      elif [[ "$bneedsconfirm" == "1" ]]; then
        move_task_file_locked "$btid" "$bpath" "${AWAITING_CONFIRM_DIR}/${btid}.json"
        printf '[apply-task] %s: awaiting human confirmation (triage batch) -- %s\n' "$btid" "$bnote"
      elif [[ "$bok" == "1" ]]; then
        if claim_done_task "$btid" "$bpath" "${DONE_DIR}/${btid}.json"; then
          node "${REPO_DIR}/src/hub-done-refresh.js" "$PIPELINE_DIR" "${DONE_DIR}/${btid}.json" 2>/dev/null || true # a piece reaching done/ refreshes its hub record now, not on the next sweep
          printf '[apply-task] %s: applied (triage batch) -- %s\n' "$btid" "$bnote"
        fi
      else
        ensure_blocked_reason "$bpath" "$bnote" "$batch_stderr"
        move_task_file_locked "$btid" "$bpath" "${BLOCKED_DIR}/${btid}.json"
        printf '[apply-task] %s: FAILED (triage batch) -- %s\n' "$btid" "$bnote" >&2
      fi
    done
fi

for file in "${other_files[@]}"; do
  task_id="$(resolve_task_id "$file")"
  report_id_mismatch "$file" "$task_id"
  printf '[apply-task] applying %s...\n' "$task_id"

  # HUB1266 apply gate: only a structured majorityVote approval lets a task apply. The decision comes from
  # python/dashboard/apply_gate_authority.py and never reads history text or detail. A missing or unreadable
  # gate holds the task (fail closed); the task stays in approved/ with an apply-gate-held history entry.
  gate_out="$(python3 -I -c 'import json,sys; sys.path.insert(0,sys.argv[1]); import apply_gate_authority as g; r=json.load(open(sys.argv[2])); mv=r.get("majorityVote") if isinstance(r,dict) else None; a,why=(False,g.HOLD_REASON_NO_STRUCTURED_VOTE) if not isinstance(mv,dict) or not isinstance(mv.get("approved"),bool) else g.apply_decision(r); print(("1" if a else "0")+"\t"+why)' "${REPO_DIR}/python/dashboard" "$file" 2>/dev/null)" || gate_out=""
  gate_allow="${gate_out%%$'\t'*}"
  gate_reason="${gate_out#*$'\t'}"
  if [[ "$gate_allow" != "1" ]]; then
    if [[ -z "$gate_reason" || "$gate_reason" == "$gate_out" ]]; then gate_reason="apply-gate-unavailable"; fi
    node -e 'const fs=require("fs");const [p,tid,reason]=process.argv.slice(1);const t=JSON.parse(fs.readFileSync(p,"utf8"));t.history=Array.isArray(t.history)?t.history:[];t.history.push({stage:"apply-gate-held",reason,taskId:tid});fs.writeFileSync(p,JSON.stringify(t,null,2));' "$file" "$task_id" "$gate_reason" 2>/dev/null || true
    printf '[apply-task] %s: held by apply gate -- %s\n' "$task_id" "$gate_reason"
    continue
  fi

  result="$(node "${REPO_DIR}/src/apply-task.js" "$file" 2>"${TEMP_DIR}/apply-stderr-${$}.tmp")"
  APPLY_EXIT_STATUS=$?
  apply_stderr="$(cat "${TEMP_DIR}/apply-stderr-${$}.tmp")"
  rm -f "${TEMP_DIR}/apply-stderr-${$}.tmp"
  succeeded="$(printf '%s' "$result" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.succeeded?"true":"false")}catch(e){console.log("false")}')"
  # Checked BEFORE succeeded -- a delete-containing Group B batch reports succeeded:false
  # (nothing was touched, so it genuinely isn't a success) but this is a hold for a human,
  # not a failure; routing it to blocked/ would bury it among real apply failures instead of
  # its own queue/awaiting-confirm/ stage. See apply-task.js's own gate comment.
  needs_confirmation="$(printf '%s' "$result" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.needsConfirmation?"true":"false")}catch(e){console.log("false")}')"
  # A decomposed adhoc parent becomes a coordinator -- it tracks its sub-tasks in
  # queue/coordinating/ and auto-completes (coordinator-sweep.js) once they all reach done/.
  # Checked before succeeded/failed: it reports succeeded:false but is neither.
  coordinating="$(printf '%s' "$result" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.coordinating?"true":"false")}catch(e){console.log("false")}')"

  # A split request that became the last step of its chain goes back to adhoc/ (it waits there on the step before it).
  requeue="$(printf '%s' "$result" | node -e 'try{const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.requeue?"true":"false")}catch(e){console.log("false")}')"

  # Applied locally, push pending (or a transient remote failure): apply-task.js left status 'retryable', so the file stays in approved/ and the next pass tries again.
  if [[ "$(node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).status==="retryable"?"1":"0")}catch(e){process.stdout.write("0")}' "$file")" == "1" ]]; then
    printf '[apply-task] %s: left in approved/ for retry (push pending or remote unreachable) -> %s\n' "$task_id" "$result" >&2
    continue
  fi

  if [[ "$requeue" == "true" ]]; then
    move_task_file_locked "$task_id" "$file" "${QUEUE_DIR}/adhoc/${task_id}.json"
    printf '[apply-task] %s: cut into a chain, back in adhoc -> %s\n' "$task_id" "$result"
  elif [[ "$coordinating" == "true" ]]; then
    move_task_file_locked "$task_id" "$file" "${COORDINATING_DIR}/${task_id}.json"
    printf '[apply-task] %s: coordinating sub-tasks -> %s\n' "$task_id" "$result"
  elif [[ "$needs_confirmation" == "true" ]]; then
    move_task_file_locked "$task_id" "$file" "${AWAITING_CONFIRM_DIR}/${task_id}.json"
    printf '[apply-task] %s: awaiting human confirmation (delete in batch) -> %s\n' "$task_id" "$result"
  elif [[ "$succeeded" == "true" ]]; then
    if claim_done_task "$task_id" "$file" "${DONE_DIR}/${task_id}.json"; then
      node "${REPO_DIR}/src/hub-done-refresh.js" "$PIPELINE_DIR" "${DONE_DIR}/${task_id}.json" 2>/dev/null || true # a piece reaching done/ refreshes its hub record now, not on the next sweep
      printf '[apply-task] %s: applied -> %s\n' "$task_id" "$result"
    fi
  else
    ensure_blocked_reason "$file" "apply failed" "$apply_stderr"
    move_task_file_locked "$task_id" "$file" "${BLOCKED_DIR}/${task_id}.json"
    printf '[apply-task] %s: FAILED -> %s\n' "$task_id" "$result" >&2
    # A stacked repair whose branch conflicts with main can never apply: file it again as one task on main.
    node "${REPO_DIR}/src/stacked-conflict-refile.js" "$PIPELINE_DIR" "${BLOCKED_DIR}/${task_id}.json" >&2 || printf '[apply-task] %s: the stacked-conflict rebuild failed; the record stays in blocked/\n' "$task_id" >&2
  fi
done

# Housekeeping: drop per-task work logs (queue/worklogs/) for tasks that have left the
# pre-merge queue. local-draft.js prunes too, but this covers a deployment where drafts
# are rare and the apply loop is the regularly-running daemon.
node "${REPO_DIR}/src/work-log.js" --prune >/dev/null 2>&1 || true
