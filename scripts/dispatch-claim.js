#!/usr/bin/env node
'use strict';

// Thin CLI over dispatchClaimNext (src/dispatch-claim.js). Called by scripts/local-worker.sh once per
// lane iteration, only when the lane has no active pin. Runs once and exits: no timer, no polling loop, no sleep.
//
// Usage: node scripts/dispatch-claim.js <instanceId> <laneType>
// stdout: one JSON line with the claimed entry, or nothing when no entry is eligible.
// exit 0: normal (entry printed, or empty queue, or lock busy -- the shell then uses its existing order).
// exit 1: unexpected error (stderr). exit 2: usage error.

const path = require('path');
const { dispatchClaimNext } = require(path.join(__dirname, '..', 'src', 'dispatch-claim.js'));

function main(argv) {
  const instanceId = argv[0];
  const laneType = argv[1];
  if (!instanceId || !laneType) {
    process.stderr.write('usage: dispatch-claim.js <instanceId> <laneType>\n');
    return 2;
  }
  let entry;
  try {
    entry = dispatchClaimNext(instanceId, laneType);
  } catch (err) {
    if (/lock busy/.test(String(err && err.message))) {
      // A busy lock is not an error: fall back to the existing claim order this tick.
      process.stderr.write(`dispatch-claim: ${err.message}\n`);
      return 0;
    }
    process.stderr.write(`dispatch-claim: ${err && err.message ? err.message : err}\n`);
    return 1;
  }
  if (entry) process.stdout.write(`${JSON.stringify(entry)}\n`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
