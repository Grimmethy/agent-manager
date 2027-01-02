'use strict';

// Sends one post-op record to each role through the injected local client. Each role's call is
// wrapped separately: one role failing does not stop the others. A failed role is escalated.
// Model options (numCtx, keep_alive, model) are owned by local-client.js; nothing is passed here.
const { escalate } = require('./escalation.js');

function buildPrompt(featureId, role, record) {
  return `Post-op review for finished feature ${featureId}, addressed to role: ${role}.\n` +
    `Record (JSON):\n${JSON.stringify(record, null, 2)}`;
}

// Returns { [role]: { status: 'sent', answer } | { status: 'failed', error } }. An empty answer counts as failed with error 'no answer'.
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
      answer = typeof result === 'string' ? result : (result && typeof result.response === 'string' ? result.response : '');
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

module.exports = { dispatchPostOp };
