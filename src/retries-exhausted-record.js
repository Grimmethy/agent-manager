'use strict';

// Build a failure record from the last rejection verdict when retries are exhausted.
// Pure function: no I/O, no side effects, no state.
// Returns an object with `category` and `reason` copied from lastVerdict.
// For a verdict with no `reason` field, `reason` will be undefined but `category` is still set,
// so the rejection is still recorded.

function buildExhaustionRecord(lastVerdict) {
  if (!lastVerdict || typeof lastVerdict !== 'object') {
    return { category: 'unclassified', reason: undefined };
  }
  if (lastVerdict.category === undefined) {
    return { category: 'unclassified', reason: lastVerdict.reason };
  }
  return {
    category: lastVerdict.category,
    reason: lastVerdict.reason,
  };
}

module.exports = { buildExhaustionRecord };
