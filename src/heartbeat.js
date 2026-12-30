'use strict';

// JS-side equivalent of agent-manager-common.sh's write_heartbeat_file -- same file
// shape, same instances/<instanceId>.json target, same stateSince-preservation logic --
// needed because a real local-model call's lock-wait now happens INSIDE the node
// process (single-flight-lock.js's withLock, since the 2026-08-22 plan/implement lock
// split moved locking out of bash and down to the individual sub-call), so bash itself
// has nothing left to report a "queued" (waiting on the lock) vs "working" (actually
// computing) distinction from -- see local-draft.js's own maybeLocked() for the actual
// queued/working transition this writes.
//
// 2026-08-25, Grimmethy: "Is there a way we can maintain the improved speed but get that
// extra status differentiation back?" -- the 2026-08-19 queued/working distinction and
// the 2026-08-22 per-sub-call lock scoping were never actually in tension; the
// distinction just needed to move to wherever the real wait now happens.
// NOTE: this file covers process-liveness only (heartbeat file freshness).
// The per-claim liveness gap (a live worker hanging mid-task) is documented
// in dead-process-check.js's "Design context: Celery analogy" block.

const fs = require('fs');
const path = require('path');
const { writeAtomicSync } = require('./atomic-write.js');
const { releaseOrphanedClaims } = require('./dispatch-claim.js');

// Kind tag on the error writeHeartbeatFile throws for an unapproved currentPass. A caller
// (src/configuration-failure.js, read by scripts/local-worker.sh) matches the message text to tell a configuration error from a transient one.
const CONFIG_ERROR_KIND = 'configuration';

// Approved currentPass values (SHARED CONTRACT, HUB1142). Covers the spec set plus every
// value the live call sites write today, so nothing that runs now changes behaviour.
const APPROVED_PASS_SET = new Set([
  'plan', 'implement', 'critique', 'review', 'apply',
  'revise', 'harness-search', 'local-agentic', 'ram', 'gpu-session',
  'model-warmup', 'endpoint-unreachable',
  'draft', 'dial', 'planlimit',
  'site-in-use', // rx580 FF-3: a lane whose model host is paused because its website is in use (scripts/local-worker.sh host-pause block)
  // The labels src/lib/draft-context.js maybeLocked / maybeLockedOn receive from their call sites (written as the heartbeat currentPass there).
  // They were missing when the allowlist landed (HUB1142 1/3), which made every draft that reached one of them throw and block.
  'orient', 'plan-critique', 'implement-retry', 'decompose-check', 'candidate-premise', 'deep-dive-grounding', 'local-agentic-write',
]);

// Lane state ledger (FF-2): one JSON line per lane status change, appended to
// <instancesDir>/lane-state.jsonl. Best-effort: a failed append must never fail the heartbeat write.
function appendLaneStateRow(instancesDir, row) {
  try {
    fs.appendFileSync(path.join(instancesDir, 'lane-state.jsonl'), JSON.stringify(row) + '\n');
  } catch (e) {
    // ledger unwritable -- the heartbeat file itself remains authoritative.
  }
}

function writeHeartbeatFile(instancesDir, instanceId, status, model, taskId, pass, startedAt) {
  const hbPath = path.join(instancesDir, `${instanceId}.json`);
  fs.mkdirSync(instancesDir, { recursive: true });
  const now = new Date().toISOString();
  let stateSince = now;
  let daemonPid;
  let prevStatus;
  let prevTaskId;
  try {
    const prev = JSON.parse(fs.readFileSync(hbPath, 'utf8'));
    prevStatus = prev.status;
    prevTaskId = prev.currentTaskId;
    const prevKey = `${prev.status}|${prev.currentPass || ''}|${prev.currentTaskId || ''}`;
    const key = `${status}|${pass || ''}|${taskId || ''}`;
    if (prevKey === key && prev.stateSince && String(prev.pid) === String(process.pid)) stateSince = prev.stateSince;
    // startedAt isn't passed on every write (bash's own callers don't always have it
    // handy either -- see that function's own optional-startedAt treatment); fall back
    // to whatever the file already recorded so a mid-task heartbeat write never blanks
    // out the worker's own uptime display.
    if (!startedAt && prev.startedAt) startedAt = prev.startedAt;
    // daemonPid (2026-09-07, Grimmethy: "the p40 has 2 tasks running on it and the gtx
    // is idle" -- root-caused live to a DIFFERENT, deeper bug than the P40 routing one:
    // this `pid` field is overwritten with THIS NODE CHILD's own process.pid every time
    // a real call is in flight, clobbering whatever the parent bash daemon last recorded
    // there (agent-manager-common.sh's write_heartbeat_file, using its own stable $$).
    // check_instance_liveness's "is this instance already claimed" guard reads that same
    // `pid` field -- so the moment a child exits (task done) and the daemon hasn't yet
    // looped back to write a fresh "idle" heartbeat, the file shows a now-dead child pid,
    // and the guard wrongly concludes the instance is unclaimed. Confirmed live: every
    // worker-* lane had TWO concurrent local-worker.sh processes running simultaneously.
    // daemonPid is a SEPARATE field only the bash wrapper ever sets -- this function
    // (only ever called from a spawned child, never the daemon itself) must carry
    // forward whatever value is already on disk rather than setting its own, so the
    // child's own pid never leaks into the field the liveness guard actually trusts.
    if (prev.daemonPid != null) daemonPid = prev.daemonPid;
  } catch (e) {
    // missing/corrupt heartbeat file -- fresh state, nothing to preserve.
  }
  if (pass && !APPROVED_PASS_SET.has(pass)) {
    const err = new Error(`writeHeartbeatFile: unapproved currentPass "${pass}"`);
    err.kind = CONFIG_ERROR_KIND;
    throw err;
  }
  const hb = {
    instanceId, pid: process.pid, model: model || null, status,
    currentTaskId: taskId || null, currentPass: pass || null,
    lastHeartbeat: now, stateSince,
  };
  if (startedAt) hb.startedAt = startedAt;
  if (daemonPid != null) hb.daemonPid = daemonPid;
  // Set while this lane is running a borrowed project's task (docs/design-notes/idle-pool-borrowing.md), so the Workers tab can say whose work it is.
  if (process.env.AGENT_MANAGER_BORROWING_FROM) hb.project = process.env.AGENT_MANAGER_BORROWING_FROM;
  // Atomic (temp + fsync + rename): this file is the pipeline's only liveness source of
  // truth, and the liveness guard treats an unreadable heartbeat as an abandoned instance,
  // so a torn write (crash, or a reader landing mid-write) could let a duplicate start.
  writeAtomicSync(hbPath, JSON.stringify(hb, null, 2));
  // Only after the heartbeat itself is written, and only on a real status change (or first write).
  if (prevStatus === undefined || prevStatus !== status) {
    appendLaneStateRow(instancesDir, { at: now, lane: instanceId, status, taskId: taskId || null, pass: pass || null });
  }
  // FF-1: Release orphaned dispatch claims when a lane goes idle or changes its current task.
  // Triggered by the event that changes the lane's working state -- no timer, no poll.
  // Best-effort: a failed sweep (busy lock, unreadable queue) must never fail the heartbeat.
  const isIdle = status === 'idle';
  const taskIdChanged = prevStatus !== undefined && prevTaskId !== taskId;
  if (isIdle || taskIdChanged) {
    try {
      releaseOrphanedClaims({ instancesDir });
    } catch (_) {
      // orphan release failed -- heartbeat is already written, lane state is fine.
    }
  }
}

// Reader-side rule (2026-10-18, brain-dump 1905; owner decision): a process that writes a
// worker-* heartbeat only so its job shows on the Workers tab -- an external eval runner,
// first worker-kaggle-p40 -- sets `"assignable": false` because it never claims from
// queue/pending/. Such a heartbeat is not lane capacity and not a draft contending for the
// local model. Only the boolean false opts out; a missing field, null or true keep the old
// behaviour. Dashboard twin: python/dashboard/app.py _worker_lane_refusal.
function isNonAssignableHeartbeat(hb) {
  return !!hb && typeof hb === 'object' && hb.assignable === false;
}

module.exports = { writeHeartbeatFile, isNonAssignableHeartbeat, APPROVED_PASS_SET, appendLaneStateRow, CONFIG_ERROR_KIND };
