'use strict';

// Pure formatter for the browser start-failure message. No I/O, no timers, no fetch.
// The caller owns the time limit; this module holds no limit constant and does not retry.

function formatStartFailure({ request, elapsedMs, status }) {
  if (typeof request !== 'string' || request.length === 0) {
    throw new TypeError('formatStartFailure: request must be a non-empty string');
  }
  if (!Number.isFinite(elapsedMs)) {
    throw new TypeError('formatStartFailure: elapsedMs must be a finite number');
  }
  if (typeof status !== 'number') {
    throw new TypeError('formatStartFailure: status must be a number');
  }
  return `${request}: no response after ${elapsedMs} ms, status ${status}`;
}

module.exports = { formatStartFailure };
