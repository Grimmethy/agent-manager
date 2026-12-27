'use strict';

// Pure grounding decision for a zero-hit search. No I/O, no timers.
// Order matters: any non-empty hits ground the task before the ladder is consulted,
// so a hit found only after every scope was tried is never dropped.
function decideGrounding({ hits, scopesTried, scopeLadder } = {}) {
  if (Array.isArray(hits) && hits.length > 0) {
    return { action: 'grounded' };
  }
  const tried = Array.isArray(scopesTried) ? scopesTried : [];
  const triedList = tried.length > 0 ? tried.join(', ') : 'none';
  if (!Array.isArray(scopeLadder) || scopeLadder.length === 0) {
    return { action: 'closed-empty-search', reason: `no scope ladder configured; scopes tried: ${triedList}` };
  }
  for (const entry of scopeLadder) {
    if (!tried.includes(entry)) {
      return { action: 'next-scope', scope: entry };
    }
  }
  return { action: 'closed-empty-search', reason: `all ladder scopes tried: ${triedList}` };
}

module.exports = { decideGrounding };
