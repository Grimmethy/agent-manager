'use strict';

// draft-sequence.js -- extracted from src/local-draft.js ([[hub-task-integration]] node-module decompose).

function seqAwaitIntentMode() {
  const v = String(process.env.AGENT_MANAGER_SEQ_AWAIT_INTENT_GATE || '').trim().toLowerCase();
  if (v === 'on') return 'on';
  if (v === 'off' || v === 'false') return 'off';
  return 'shadow';
}

module.exports = { seqAwaitIntentMode };
