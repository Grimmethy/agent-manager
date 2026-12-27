'use strict';

// Escalation gate: a pure decision over one finished attempt. It makes no timer, poll, wait, model call, or file access.
// The caller supplies the fingerprints and category, then writes the returned record with logPipelineEvent.

// Spec-conflict categories: a repeat of the identical blocker means escalating the tier will not help.
const SPEC_CONFLICT = new Set(['layout-mismatch', 'unresolved-design']);

// Decides what to do after one attempt.
// - Identical fingerprint for a spec conflict -> outcome 'repeat-blocker', no escalation, tier unchanged. A repeat is not progress.
// - missing-data-source -> one 'clarification-request' signal, no escalation, tier unchanged. Once a request exists, it is 'awaiting-clarification' with no signal.
// - Anything else -> escalate to the next tier, outcome 'progress'.
// Returns { escalate, nextTier, signal, record } where record is { tier, fingerprint, outcome, category }.
function decideEscalation({ currentFingerprint, lastFingerprint, blockerCategory, tier, clarificationAlreadyRequested = false } = {}) {
  const currentTier = Number.isInteger(tier) ? tier : 0;
  const category = typeof blockerCategory === 'string' ? blockerCategory : 'other';
  const fingerprint = typeof currentFingerprint === 'string' ? currentFingerprint : null;
  const previous = typeof lastFingerprint === 'string' ? lastFingerprint : null;
  // A null fingerprint (no repo head) never counts as identical to another.
  const identical = fingerprint !== null && previous !== null && fingerprint === previous;

  let escalate = true;
  let nextTier = currentTier + 1;
  let signal = null;
  let outcome = 'progress';

  if (category === 'missing-data-source') {
    escalate = false;
    nextTier = currentTier;
    if (clarificationAlreadyRequested) {
      outcome = 'awaiting-clarification';
    } else {
      signal = 'clarification-request';
      outcome = 'clarification-request';
    }
  } else if (identical && SPEC_CONFLICT.has(category)) {
    escalate = false;
    nextTier = currentTier;
    outcome = 'repeat-blocker';
  }

  return {
    escalate,
    nextTier,
    signal,
    record: { tier: currentTier, fingerprint, outcome, category },
  };
}

module.exports = { decideEscalation };
