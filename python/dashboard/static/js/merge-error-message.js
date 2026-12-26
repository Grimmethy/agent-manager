// Merge error message helper (2026-11-05, unmerged-branches-409): extract a human-readable
// reason from a merge endpoint response body, regardless of which JSON key the server
// chose to put it in. The merge route returns {reason: ...} for its 409s, but other
// routes (and Flask's default abort() HTML) may use 'error', 'description', or 'message'.
// This helper normalizes them so the UI never has to branch on the key name.
//
// The helper is loaded in index.html BEFORE branches-joblist-hardware-tabs.js so the global
// is available when the merge click handler runs.

function mergeErrorMessage(status, body) {
  if (!body || typeof body !== 'object') {
    return `HTTP ${status}`;
  }
  // Try each key in priority order; the merge route uses 'reason', but we fall back
  // to the other common keys so any 409 the server returns gets a readable message.
  const keys = ['reason', 'error', 'description', 'message'];
  for (const key of keys) {
    if (body[key] && typeof body[key] === 'string') {
      return body[key];
    }
  }
  return `HTTP ${status}`;
}

// Export for Node tests (node --test python/dashboard/static/js/merge-error-message.test.js).
// In the browser, this function is a global and the module.exports line is a no-op.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { mergeErrorMessage };
}
