'use strict';

// Pure stop-reason mapping for a single model attempt. No I/O, no timers, no state.
// Not wired into any caller yet; callers move to this in later steps.
const { CUT_OFF_TOOL_CALL_RE } = require('./tool-loop-audit');

// endInfo: { doneReason, content }
// Returns a specific stop-reason string. An unrecognised end is never 'other': it is
// 'unmapped-<raw value>' so the raw value stays visible to the caller.
function mapAttemptStopReason(endInfo) {
  const { doneReason, content } = endInfo || {};
  if (doneReason == null || doneReason === '') return 'no-done-reason';
  if (doneReason === 'stop') return 'done-reason-stop';
  if (doneReason === 'length') {
    return CUT_OFF_TOOL_CALL_RE.test(typeof content === 'string' ? content : '')
      ? 'tool-loop-exhausted'
      : 'length';
  }
  return 'unmapped-' + String(doneReason);
}

module.exports = { mapAttemptStopReason };
