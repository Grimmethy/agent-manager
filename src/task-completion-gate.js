'use strict';

// Completion gate: decides whether a task whose draft is a decompose proposal or a
// question may move to done/. Allowed only when the draft was applied or explicitly
// resolved. Pure function: no I/O, no child processes, no local-model calls.
//
// Like the rest of this codebase's exported helpers, a refusal is a returned value,
// never a thrown exception. Every refused path returns a non-empty string `blocker`
// and a non-empty string `reason` so the caller can keep the task out of done/ and
// say why.

const GATED_DRAFT_TYPES = new Set(['decompose', 'question']);

function gateCompletion({ draftType, applied, resolved } = {}) {
  if (!GATED_DRAFT_TYPES.has(draftType)) {
    return {
      allowDone: true,
      blocker: null,
      reason: `draft type "${draftType}" is not gated`,
    };
  }

  if (applied || resolved) {
    return {
      allowDone: true,
      blocker: null,
      reason: `${draftType} draft was ${applied ? 'applied' : 'resolved'}`,
    };
  }

  return {
    allowDone: false,
    blocker: `${draftType} draft was neither applied nor resolved`,
    reason: `refusing to move a ${draftType} task to done/ until its draft is applied or explicitly resolved`,
  };
}

module.exports = { gateCompletion };
