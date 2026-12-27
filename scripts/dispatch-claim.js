#!/usr/bin/env node
'use strict';

// Thin CLI over dispatchClaimNext (src/dispatch-claim.js). Called by scripts/local-worker.sh once per
// lane iteration, only when the lane has no active pin. Runs once and exits: no timer, no polling loop, no sleep.
//
// Usage: [AGENT_MANAGER_DISPATCH_SKIP=id1,id2] node scripts/dispatch-claim.js <instanceId> <laneType>
// AGENT_MANAGER_DISPATCH_URGENT_ONLY=true: only a pinned or critical entry is claimed (the lane asks this before it takes an ordinary review).
// stdout: one JSON line with the claimed entry, or nothing when no entry is eligible.
// exit 0: normal (entry printed, or empty queue). exit 3: lock busy (stderr, nothing on stdout; the shell then uses its existing order).
// exit 1: unexpected error (stderr). exit 2: usage error.

const path = require('path');
const { dispatchClaimNext } = require(path.join(__dirname, '..', 'src', 'dispatch-claim.js'));

// AGENT_MANAGER_DISPATCH_SKIP: comma-separated task ids this lane passes over this tick (FF-12: entries it found not claimable in their own
// project a moment ago, see dispatch_claim_tick in scripts/local-worker.sh). They stay unclaimed for other lanes; empty = skip nothing.
function skipList(raw) {
  return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function main(argv) {
  const instanceId = argv[0];
  const laneType = argv[1];
  if (!instanceId || !laneType) {
    process.stderr.write('usage: dispatch-claim.js <instanceId> <laneType>\n');
    return 2;
  }
  let entry;
  try {
    entry = dispatchClaimNext(instanceId, laneType, { skipTaskIds: skipList(process.env.AGENT_MANAGER_DISPATCH_SKIP), urgentOnly: process.env.AGENT_MANAGER_DISPATCH_URGENT_ONLY === 'true' });
  } catch (err) {
    if (err && err.code === 'DISPATCH_LOCK_BUSY') {
      // A busy lock is not an error: the shell falls back to the existing claim order this tick.
      process.stderr.write(`dispatch-claim: ${err.message}\n`);
      return 3;
    }
    process.stderr.write(`dispatch-claim: ${err && err.message ? err.message : err}\n`);
    return 1;
  }
  if (entry) process.stdout.write(`${JSON.stringify(entry)}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { skipList };
