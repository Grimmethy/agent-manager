'use strict';

// Dispatch hold (FF-7): is a task held by a LIVE dispatch-queue claim of a node? A node that claims from the dispatch queue (src/node-claim.js, dispatch mode) gets a leasedTo stamp on wok's
// record and no lease row, so the stale-stamp release (src/lend-task.js releaseStaleLeasedTo) and the orphan log (src/node-registry-server.js) must leave a stamp alone while the claim is live.
// The claim is live by the rule of src/dispatch-claim.js (an instance heartbeat file, else the node registry's lastSeen, within STALE_HEARTBEAT_SECONDS); the queue file is the one
// src/dispatch-queue-store.js reads (AGENT_MANAGER_DISPATCH_QUEUE). Never throws: an unreadable queue means "no live claim", which is the behaviour before this module existed.
//   hasLiveDispatchClaim(taskId, nodeId, opts) -> boolean       opts: {now, env, instancesDir, pipelineDir, nodeLastSeen} as for dispatchClaimNext
//   withoutLiveDispatchClaims(orphans, opts)   -> orphans [{taskId, node}] minus those held by a live claim of that node

const { readQueue } = require('./dispatch-queue-store');
const { heartbeatIsStale, resolveInstancesDir } = require('./dispatch-claim');

function hasLiveDispatchClaim(taskId, nodeId, opts = {}) {
  if (typeof taskId !== 'string' || !taskId || typeof nodeId !== 'string' || !nodeId) return false;
  try {
    const nowMs = opts.now != null ? opts.now : Date.now();
    const instancesDir = resolveInstancesDir(opts);
    return readQueue().some((entry) => entry.taskId === taskId && entry.claimedBy === nodeId && !heartbeatIsStale(instancesDir, nodeId, nowMs, opts));
  } catch (e) {
    return false;
  }
}

function withoutLiveDispatchClaims(orphans, opts = {}) {
  return (Array.isArray(orphans) ? orphans : []).filter((o) => !hasLiveDispatchClaim(o && o.taskId, o && o.node, opts));
}

module.exports = { hasLiveDispatchClaim, withoutLiveDispatchClaims };
