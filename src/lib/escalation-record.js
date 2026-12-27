'use strict';

// Validates and builds an escalation record: one decision statement plus the
// evidence that supports it. Throws a descriptive Error on invalid input.

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// A decision is a single statement: no newlines and no second sentence after a
// terminator (. ! ?) followed by more text.
function isSingleStatement(text) {
  if (/[\r\n]/.test(text)) return false;
  return !/[.!?]\s+\S/.test(text.trim());
}

function buildEscalation({ decision, evidence } = {}) {
  if (!isNonEmptyString(decision)) {
    throw new Error('escalation: decision is required and must be a non-empty string');
  }
  const trimmed = decision.trim();
  if (!isSingleStatement(trimmed)) {
    throw new Error('escalation: decision must be a single statement');
  }
  if (!Array.isArray(evidence) || evidence.length === 0) {
    throw new Error('escalation: evidence must be a non-empty array');
  }
  if (!evidence.every(isNonEmptyString)) {
    throw new Error('escalation: every evidence item must be a non-empty string');
  }
  return { decision: trimmed, evidence: evidence.slice() };
}

module.exports = { buildEscalation };
