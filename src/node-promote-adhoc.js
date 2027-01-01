'use strict';

// Pure promotion step for the node-side queue: moves records from adhoc to pending for one node.
// No I/O, no timers, no loops. The caller holds the queue lock and writes the returned state.
// A record moves only when leasedTo === nodeId, it is resolved, and dependsOn is absent, null or empty.
// dependsOnResolved is accepted as the boolean true, or as the verified node-side shape {ids, checkedAt}
// with an empty ids array (src/node-claim.js:375, src/node-intake-server.js:259).
// state.blocked is passed through unchanged.

function isResolved(r) {
  const d = r.dependsOnResolved;
  if (d === true) return true;
  return d !== null && typeof d === 'object' && Array.isArray(d.ids) && d.ids.length === 0;
}

function hasNoDeps(r) {
  const d = r.dependsOn;
  return d == null || (Array.isArray(d) && d.length === 0);
}

function promotable(nodeId, r) {
  return r.leasedTo === nodeId && isResolved(r) && hasNoDeps(r);
}

function promoteAdhoc(nodeId, state) {
  const movers = state.adhoc.filter((r) => promotable(nodeId, r));
  const remaining = state.adhoc.filter((r) => !promotable(nodeId, r));
  const existing = new Set(state.pending.map((r) => r.id));
  const added = movers.filter((r, i, arr) => {
    if (existing.has(r.id)) return false;
    return arr.findIndex((x) => x.id === r.id) === i;
  });
  return {
    adhoc: remaining,
    pending: [...state.pending, ...added],
    blocked: state.blocked,
  };
}

module.exports = { promoteAdhoc };
