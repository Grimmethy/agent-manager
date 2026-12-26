// Pure policy for the zero-candidate apply guard. Decides from STRUCTURED inputs only
// (the source kind and the zeroCandidates flag) whether a zero-candidate result should
// block apply. It never reads free-text prose.

// Discovery/candidate sources: zero candidates is a legitimate outcome (nothing found).
const DISCOVERY_SOURCE_KINDS = Object.freeze(new Set([
  'arch_discovery',
  'arch_import',
  'observability_review',
  'performance_review',
  'unused_export',
]));

// Fulfilment, fix and adhoc-draft sources: zero candidates is a failure.
const GUARDED_SOURCE_KINDS = Object.freeze(new Set([
  'arch_review',
  'observability_fix',
  'performance_fix',
  'adhoc',
]));

/**
 * Returns true only when the source kind is guarded AND zeroCandidates is exactly true.
 * Discovery kinds, a false/absent flag, and unknown kinds all return false.
 */
function shouldBlockZeroCandidate({ sourceKind, zeroCandidates } = {}) {
  if (zeroCandidates !== true) return false;
  return GUARDED_SOURCE_KINDS.has(sourceKind);
}

module.exports = { shouldBlockZeroCandidate, DISCOVERY_SOURCE_KINDS, GUARDED_SOURCE_KINDS };
