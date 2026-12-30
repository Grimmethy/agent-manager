'use strict';

// Pure re-offer decision for one held task id (multi-node re-offer, step 1 of 4).
// decideHeldOffer(input) -> { offer, reason }. The caller supplies every value: this module does no file, network or clock access
// beyond parsing the ISO times it is given. `busy` is true when the id has a live lease, a file in drafting/<worker>, or a file in node-outbox.
// Checks run in this order: busy -> 'node-working'; nodeBlockedCount at maxNodeBlocks -> 'node-blocked-limit';
// latestReturnAt unreadable -> 'return-time-unreadable'; latestRequeueAt newer than latestReturnAt -> offer 'reoffer';
// anything else -> 'no-newer-requeue'.

// An ISO string (or epoch ms) as epoch ms, or NaN when it is null, undefined or not a parseable time.
function timeOf(value) {
  if (value === null || value === undefined || value === '') return NaN;
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? t : NaN;
}

function decideHeldOffer(input) {
  const i = input && typeof input === 'object' ? input : {};
  if (i.busy) return { offer: false, reason: 'node-working' };
  if (i.nodeBlockedCount >= i.maxNodeBlocks) return { offer: false, reason: 'node-blocked-limit' };
  const returned = timeOf(i.latestReturnAt);
  if (!Number.isFinite(returned)) return { offer: false, reason: 'return-time-unreadable' };
  const requeued = timeOf(i.latestRequeueAt);
  if (Number.isFinite(requeued) && requeued > returned) return { offer: true, reason: 'reoffer' };
  return { offer: false, reason: 'no-newer-requeue' };
}

module.exports = { decideHeldOffer };
