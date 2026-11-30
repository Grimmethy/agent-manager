'use strict';

// Lease heartbeat (multi-node plan, piece 4b): renews a lease's expiry without
// touching the ledger file. The caller (a node, or a reclaim pass) holds the row
// in memory, calls heartbeat() to push expiresAt forward, then persists the row
// (or the whole ledger) itself. Pure utility, no side effects.

function heartbeat(row, now, ttlMs) {
  if (!row || typeof row !== 'object') return row;
  return { ...row, expiresAt: new Date(now + ttlMs).toISOString() };
}

module.exports = { heartbeat };
