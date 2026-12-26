// Pure classifier for blocker types that should be requeued instead of rejected.
// The accepted blocker-type values are supplied by the caller (from config or env);
// this module hardcodes no vocabulary, reads no environment, touches no files and
// starts no timers (ADR-0024). Nothing calls it yet.

/**
 * Parse a comma-separated list of blocker-type values.
 * Entries are trimmed and lowercased; empty entries are dropped.
 * A non-string input yields an empty list.
 */
function parseInfraErrorBlockerTypes(raw) {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

/**
 * True only when blockerType (after trim and lowercase) matches an entry of
 * acceptedTypes (after the same normalization). A non-array acceptedTypes,
 * or a non-string blockerType, returns false.
 */
function isInfraErrorBlockerType(blockerType, acceptedTypes) {
  if (typeof blockerType !== 'string') return false;
  if (!Array.isArray(acceptedTypes)) return false;
  const normalized = blockerType.trim().toLowerCase();
  if (normalized.length === 0) return false;
  return acceptedTypes.some(
    (entry) => typeof entry === 'string' && entry.trim().toLowerCase() === normalized,
  );
}

module.exports = { isInfraErrorBlockerType, parseInfraErrorBlockerTypes };
