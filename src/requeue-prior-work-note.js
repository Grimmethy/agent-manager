'use strict';

// One sentence for a prompt, saying the prior work is earlier approved work returned from done/,
// with the requeue reason read from the record. Returns '' when the record carries none of the
// fields a done/ requeue captures, so prompts for every other record are unchanged.
const CAPTURED_FIELDS = ['priorPartialDiff', 'headCommit', 'keepRef'];

function requeuePriorWorkNote(record) {
  if (!record || typeof record !== 'object') return '';
  const hasCaptured = CAPTURED_FIELDS.some((key) => {
    const v = record[key];
    return typeof v === 'string' ? v.trim() !== '' : v != null;
  });
  if (!hasCaptured) return '';
  const reason = typeof record.requeueReason === 'string' ? record.requeueReason.trim() : '';
  return reason
    ? `The prior work is earlier approved work returned from done/ (requeue reason: ${reason}).`
    : 'The prior work is earlier approved work returned from done/.';
}

module.exports = { requeuePriorWorkNote };
