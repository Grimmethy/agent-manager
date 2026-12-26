'use strict';

// Node send gate: decides whether a drafted record on a node may go to the outbox, using the SAME rule wok's intake applies (src/review-package.js validatePackage).
// Before 2026-12-05 the worker only checked that one of four fields was non-empty, so a draft with text but no diff (and no stop, no-changes or decompose outcome) was
// sent, refused by wok with HTTP 400 'record.rawDiff must be a non-empty string', and the task came back. An unsendable record is now blocked on the node with a
// 'blocked' history entry, which is a recorded failure the overseer's two-failure rule can act on.
//   node src/node-send-gate.js check <record.json>          prints the reason when the record is NOT sendable, nothing when it is; always exit 0
//   node src/node-send-gate.js block <record.json> <reason>   sets status blocked, blockedReason and appends a 'blocked' history entry in place

const fs = require('fs');
const { buildRecordPackage, validatePackage } = require('./review-package.js');

// -> '' when the record may be sent, else the reason. Never throws.
function sendGap(record) {
  try {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return 'record is not an object';
    if (typeof record.id !== 'string' || !record.id) return 'record has no id';
    const verdict = validatePackage(buildRecordPackage({ record, nodeId: 'node' }));
    return verdict.ok ? '' : `wok's intake would refuse it: ${verdict.reason}`;
  } catch (e) {
    return `record check failed: ${String(e && e.message || e).slice(0, 120)}`;
  }
}

function blockRecord(record, reason, now = Date.now()) {
  const at = new Date(now).toISOString();
  const history = (Array.isArray(record.history) ? record.history : []).concat({ stage: 'blocked', at, detail: reason });
  return { ...record, status: 'blocked', blockedReason: reason, history };
}

module.exports = { sendGap, blockRecord };

if (require.main === module) {
  const [cmd, file, ...rest] = process.argv.slice(2);
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (cmd === 'check') {
      const gap = sendGap(record);
      if (gap) console.log(gap);
    } else if (cmd === 'block') {
      fs.writeFileSync(file, JSON.stringify(blockRecord(record, rest.join(' ') || 'not sendable')));
    } else {
      process.exit(2);
    }
  } catch (e) {
    if (cmd === 'check') console.log(`record unreadable: ${e.message}`);
    else process.exit(2);
  }
}
