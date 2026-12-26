'use strict';

// Worker-infra-fault detector (HUB1288 2/3). Pure: takes a completed record, reads its
// toolSessionTelemetry (shape written by buildToolSessionTelemetry, HUB1288 1/3), and
// returns one of:
//   'tools-disabled-intentional' - tools were switched off for this run (toolsEnabled !== true)
//   'worker-infra-fault'         - tools were on, the tool client started, and zero results came back
//   'normal'                     - anything else
// No I/O, no timers, no model or HTTP access. Malformed telemetry throws TypeError so a
// fault can never be hidden behind a default value.

function isPlainObject(x) {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

function requireTelemetry(record) {
  if (!isPlainObject(record)) throw new TypeError('classifySession: record must be a non-null object');
  const t = record.toolSessionTelemetry;
  if (!isPlainObject(t)) throw new TypeError('classifySession: record.toolSessionTelemetry is missing or not an object');
  if (typeof t.toolsEnabled !== 'boolean') throw new TypeError('classifySession: toolsEnabled must be a boolean');
  if (typeof t.toolClientInitialized !== 'boolean') throw new TypeError('classifySession: toolClientInitialized must be a boolean');
  if (typeof t.toolCallCount !== 'number') throw new TypeError('classifySession: toolCallCount must be a number');
  if (typeof t.toolResultCount !== 'number') throw new TypeError('classifySession: toolResultCount must be a number');
  if (!(t.toolFailureReason === null || typeof t.toolFailureReason === 'string')) {
    throw new TypeError('classifySession: toolFailureReason must be a string or null');
  }
  return t;
}

function classifySession(record) {
  const t = requireTelemetry(record);
  if (t.toolsEnabled !== true) return 'tools-disabled-intentional';
  if (t.toolClientInitialized === true && t.toolResultCount === 0) return 'worker-infra-fault';
  return 'normal';
}

module.exports = { classifySession };
