'use strict';

// Grill per-kind auto-decision (FF-4). Pure: callers pass case records and a fileTask callback.
// A kind is auto-decided when its last WINDOW answers (across all features, in file order) reach AUTO_PERCENT accepted.
// A kind that drops from auto back below the bar goes back to the owner and files exactly one investigation task.
// NEVER_AUTO kinds stay with the owner whatever their rate.

const { NEVER_AUTO } = require('./question-kinds');

const WINDOW = 100;
const AUTO_PERCENT = 95;

function windowFor(kind, records) {
  const ofKind = (records || []).filter((r) => r && r.qkind === kind);
  const last = ofKind.slice(-WINDOW);
  const accepted = last.filter((r) => r.accepted === true).length;
  return { accepted, total: last.length };
}

function decideKind({ kind, records, previous = 'owner', fileTask }) {
  const { accepted, total } = windowFor(kind, records);
  const percent = total ? Math.floor((accepted * 100) / total) : 0;
  const clears = total >= WINDOW && accepted * 100 >= AUTO_PERCENT * total;
  const status = !NEVER_AUTO.has(kind) && clears ? 'auto' : 'owner';
  let filed = false;
  if (status === 'owner' && previous === 'auto') {
    if (typeof fileTask !== 'function') throw new Error('accept-window: fileTask callback is required');
    fileTask({
      title: `Grill kind ${kind} fell to ${percent}%: why and how to repair`,
      description: `Grill kind ${kind} is back with the owner: ${accepted} of the last ${total} answers were accepted (${percent}%), below ${AUTO_PERCENT}%. Find out why the owner stopped accepting the recommendation for this kind and propose how to repair it.`,
    });
    filed = true;
  }
  return { kind, status, accepted, total, percent, filed };
}

module.exports = { WINDOW, AUTO_PERCENT, windowFor, decideKind };
