'use strict';
// In-memory cache of terminal pieces. Only records that are status 'done'
// and carry a non-empty mergedAt are admitted. State lives in one module-level
// Map. No timers, no intervals, no disk access.

const cache = new Map();

function get(id) {
  return cache.get(id);
}

function set(id, record) {
  if (record && record.status === 'done' && record.mergedAt) {
    cache.set(id, record);
  }
}

function invalidate(id) {
  cache.delete(id);
}

module.exports = { get, set, invalidate };
