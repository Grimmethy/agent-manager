'use strict';

// Failure signature and verdict routing for executed verification.
// failureSignature normalizes a block reason into a stable key so repeated
// failures on the same root cause can be detected and routed differently
// (e.g., from 'blocked' to 'needs-fix' after N retries).
// routeVerdict decides the next task state based on the new signature and
// the previous one: if the signature matches, the task is in a retry loop
// and should be marked for manual intervention; otherwise it's a fresh block.

function failureSignature(verdict) {
  if (!verdict || typeof verdict !== 'string') return 'null';
  // Normalize: remove numbers, hex IDs, timestamps, and collapse whitespace
  const normalized = verdict
    .toLowerCase()
    .replace(/\d+/g, 'N')
    .replace(/[a-f0-9]{7,}/g, 'H')
    .replace(/\\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  return normalized;
}

function routeVerdict(verdict, previousSignature) {
  const newSignature = failureSignature(verdict);
  
  // If we've seen this exact signature before, the task is in a retry loop
  if (previousSignature && previousSignature === newSignature) {
    return {
      state: 'needs-fix',
      cause: 'repeated-failure: same executed-verification failure detected on retry',
      signature: newSignature,
    };
  }
  
  // Fresh failure or different signature: normal block
  return {
    state: 'blocked',
    cause: null,
    signature: newSignature,
  };
}

module.exports = { failureSignature, routeVerdict };
