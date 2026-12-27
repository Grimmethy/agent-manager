'use strict';

// Whole-token grounding matcher for cited values (e.g. ungrounded-field checks).
// A token is a maximal run of [A-Za-z0-9_]; a cited value counts as grounded only when
// it appears as a whole token, matched case-insensitively. So MAX_ATTEMPT does NOT match
// MAX_ATTEMPTS, but MAX_ATTEMPTS followed by a comma or period does.
//
// Pure: no I/O of its own. The caller supplies the window text and a readFullSource()
// callback, which is invoked only when the window misses. Errors thrown by readFullSource
// propagate to the caller.

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Returns the offset of the first whole-token occurrence of value in text, or -1.
function findWholeToken(text, value) {
  const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(value)}(?![A-Za-z0-9_])`, 'i');
  const m = re.exec(text);
  return m ? m.index : -1;
}

function matchCitedValue({ citedValue, windowText, readFullSource }) {
  if (typeof citedValue !== 'string' || citedValue.trim() === '') {
    return {
      found: false,
      matchedVia: 'none',
      location: null,
      reason: 'cited value is empty or not a string; there is nothing to match',
    };
  }
  const value = citedValue.trim();

  const win = typeof windowText === 'string' ? windowText : '';
  const windowOffset = findWholeToken(win, value);
  if (windowOffset !== -1) {
    return {
      found: true,
      matchedVia: 'window',
      location: `window offset ${windowOffset}`,
      reason: `cited value "${value}" found as a whole token in the window`,
    };
  }

  const full = typeof readFullSource === 'function' ? readFullSource() : undefined;
  if (typeof full !== 'string') {
    return {
      found: false,
      matchedVia: 'none',
      location: null,
      reason: `cited value "${value}" not found in the window; full source unavailable (readFullSource returned a non-string)`,
    };
  }

  const fullOffset = findWholeToken(full, value);
  if (fullOffset !== -1) {
    return {
      found: true,
      matchedVia: 'full-source',
      location: `full source offset ${fullOffset}`,
      reason: `cited value "${value}" not found in the window but found as a whole token in the full source`,
    };
  }

  return {
    found: false,
    matchedVia: 'none',
    location: null,
    reason: `cited value "${value}" not found as a whole token in the window or the full source`,
  };
}

module.exports = { matchCitedValue };
