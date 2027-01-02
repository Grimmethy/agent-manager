'use strict';

// Pure merge rules for the status view's optimistic "accepted" rows.
// No fs, network, timer or queue access: callers pass in the persisted
// records and the observed-starts map.

const observedStarts = new Map();

function markAccepted(id, now = Date.now()) {
  observedStarts.set(id, now);
}

function clearAccepted(id) {
  observedStarts.delete(id);
}

function visibleItems(persistedRecords, observedStarts, opts) {
  if (typeof opts?.hasRealContent !== 'function') {
    throw new TypeError('visibleItems requires opts.hasRealContent predicate');
  }
  const seen = new Set();
  const rows = [];
  for (const record of persistedRecords || []) {
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    if (opts.hasRealContent(record) || observedStarts.has(record.id)) {
      rows.push(record);
    }
  }
  const placeholders = [];
  for (const [id, startedAt] of observedStarts) {
    if (seen.has(id)) continue;
    placeholders.push({ id, state: 'accepted', placeholder: true, startedAt });
  }
  placeholders.sort((a, b) => a.startedAt - b.startedAt);
  return [...rows, ...placeholders];
}

module.exports = { observedStarts, markAccepted, clearAccepted, visibleItems };
