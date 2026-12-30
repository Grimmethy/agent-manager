// What a STALE worker card's badge says (owner decision 2026-12-15, friction row 1243): a stale heartbeat alone does not say whether the lane is broken.
// The server adds processAlive to a stale /api/instances entry (is the daemon behind the heartbeat still running): alive -> "idle, waiting" (grey), gone ->
// "dead" (red; the card's Restart button, worker-switch-ui.js, starts it again), not known -> the older STALE / yielding label. Text only, no hover needed (375 px).
// A plain global <script> loaded after worker-status-helpers.js (workerStaleLabel); the guarded export lets `node --test` require it.

function workerStaleBadge(inst, gpuSessionActive) {
  const stale = !!(inst && inst.stale);
  if (stale && gpuSessionActive) return { label: workerStaleLabel({ stale, gpuSessionActive }), cls: 'bad' };
  // A live daemon holding a task is working (a long draft); its heartbeat age is shown when the payload carries it (instances.py heartbeatAgeSeconds, null when unknown).
  if (stale && inst.processAlive === true && inst.currentTaskId) {
    const age = inst.heartbeatAgeSeconds;
    return { label: 'working' + (age == null ? '' : ' · heartbeat ' + fmtAge(age) + ' ago'), cls: 'ok' };
  }
  if (stale && inst.processAlive === true) return { label: 'idle, waiting', cls: 'idle' };
  if (stale && inst.processAlive === false) return { label: 'dead', cls: 'bad' };
  return { label: workerStaleLabel({ stale, gpuSessionActive }), cls: 'bad' };
}

if (typeof module !== 'undefined') module.exports = { workerStaleBadge };
