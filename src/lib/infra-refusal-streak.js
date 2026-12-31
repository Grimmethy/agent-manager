'use strict';

// infra-refusal-streak.js: pure helpers that count consecutive connection-refused errors from the model host.
//
//   isConnectionRefused(err) -> boolean
//   createRefusalStreak() -> { record(err) -> boolean, reset() }
//
// record(err) returns true when the consecutive ECONNREFUSED count reaches REFUSAL_THRESHOLD_N, and false otherwise.
// Any non-refusal error resets the count. reset() clears the count.
//
// Refusal detection is deliberately narrower than classifyError() in infra-outage.js: it also inspects
// err.cause.code and err.message, which classifyError() does not. The code string is taken from the shared
// TRANSPORT_CODES set in infra-outage.js, so this module never redefines the infra classification.
//
// Purity contract: no I/O, no clock reads, no randomness, no background scheduling. Errors are supplied one at a time by the caller.

const { TRANSPORT_CODES } = require('./infra-outage.js');

const REFUSED_CODE = 'ECONNREFUSED';

// Judgment call: three consecutive connection refusals from the model host count as an outage (change here to give up sooner or later).
const REFUSAL_THRESHOLD_N = 3;

// Load-time sanity check against the shared infra classification (no I/O).
if (!TRANSPORT_CODES.has(REFUSED_CODE)) {
  throw new Error('infra-refusal-streak: ' + REFUSED_CODE + ' missing from TRANSPORT_CODES');
}

function isConnectionRefused(err) {
  if (err === null || err === undefined) return false;
  if (typeof err !== 'object' && typeof err !== 'function') return false;
  if (err.code === REFUSED_CODE) return true;
  if (err.cause && err.cause.code === REFUSED_CODE) return true;
  return String(err.message ?? '').includes(REFUSED_CODE);
}

function createRefusalStreak() {
  let count = 0;

  function record(err) {
    if (!isConnectionRefused(err)) {
      count = 0;
      return false;
    }
    count += 1;
    return count >= REFUSAL_THRESHOLD_N;
  }

  function reset() {
    count = 0;
  }

  return { record, reset };
}

module.exports = { isConnectionRefused, createRefusalStreak, REFUSAL_THRESHOLD_N };
