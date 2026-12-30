'use strict';

// Sends one post-op record to each role through the injected local client. Each role's call is
// wrapped separately: one role failing does not stop the others. A failed role is escalated.
// Model options (numCtx, keep_alive, model) are owned by local-client.js; nothing is passed here.
const { escalate } = require('./escalation.js');

// Counts the prompt states as fact. Computed by script from the record so the model never counts
// them from the list. Returns null when the record has no per-piece data (nothing to count).
function summarizeCounts(record) {
  const tries = record && record.triesPerPiece;
  if (!tries || typeof tries !== 'object') return null;
  if (typeof record.firstTryPasses !== 'number') return null;
  const pieces = Object.keys(tries).length;
  const firstTryPasses = record.firstTryPasses;
  const firstTryShare = pieces === 0 ? 0 : Math.round((firstTryPasses / pieces) * 100);
  const stalls = Array.isArray(record.stalls) ? record.stalls.length : 0;
  return { pieces, firstTryPasses, firstTryShare, stalls };
}

function buildPrompt(featureId, role, record) {
  const counts = summarizeCounts(record);
  const countLine = counts
    ? `Counts computed by script from the record: ${counts.pieces} pieces, ${counts.firstTryPasses} first-try passes ` +
      `(${counts.firstTryShare}% first-try), ${counts.stalls} stalls. Use these numbers as given; do not recount from the list.\n`
    : '';
  return `Post-op review for finished feature ${featureId}, addressed to role: ${role}.\n` +
    countLine +
    `Record (JSON):\n${JSON.stringify(record, null, 2)}`;
}

// Returns { [role]: { status: 'sent', answer } | { status: 'failed', error } }. An empty answer counts as failed with error 'no answer'.
// A review that stopped at the output limit (done_reason 'length') is failed with error 'output limit reached' and its partial text is not kept.
// If escalate() itself throws, every role is still processed first; the escalate error is then
// re-thrown with the complete status object attached as err.dispatchStatus.
async function dispatchPostOp(featureId, record, roles, client) {
  const statuses = {};
  let escalateError = null;
  for (const role of roles) {
    let answer = '';
    let failure = null;
    try {
      // callOnce returns the raw Ollama body; its answer text is the `response` field.
      const result = await client.callOnce({ prompt: buildPrompt(featureId, role, record), source: role });
      if (result && typeof result === 'object' && result.done_reason === 'length') {
        failure = 'output limit reached';
      } else {
        answer = typeof result === 'string' ? result : (result && typeof result.response === 'string' ? result.response : '');
      }
    } catch (error) {
      failure = error;
    }
    if (failure === null && answer.trim().length === 0) failure = 'no answer';
    if (failure === null) {
      statuses[role] = { status: 'sent', answer };
      continue;
    }
    statuses[role] = { status: 'failed', error: failure };
    try {
      escalate({ featureId, stage: 'dispatch', role, error: failure });
    } catch (escalationError) {
      if (!escalateError) escalateError = escalationError;
    }
  }
  if (escalateError) {
    escalateError.dispatchStatus = statuses;
    throw escalateError;
  }
  return statuses;
}

module.exports = { dispatchPostOp, summarizeCounts };
