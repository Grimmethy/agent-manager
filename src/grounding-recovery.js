'use strict';

const crypto = require('node:crypto');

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

// Deterministic hash of ids and groundingInputs (no task text).
// Returns null on invalid input so callers can reject before hashing.
function groundingFingerprint({ ids, groundingInputs } = {}) {
  if (!Array.isArray(ids) || !Array.isArray(groundingInputs)) {
    return null;
  }
  if (ids.length === 0 || groundingInputs.length === 0) {
    return null;
  }
  const canonical = JSON.stringify({
    ids: [...ids].sort(),
    groundingInputs: groundingInputs.map((g) =>
      typeof g === 'object' && g !== null
        ? JSON.parse(JSON.stringify(g))
        : g
    ).sort((a, b) => {
      if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
      const sa = JSON.stringify(a);
      const sb = JSON.stringify(b);
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    }),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

// Returns the subset of paths referenced in `draft` that are absent from searchResults.
// Never mutates inputs.
function checkDraftPaths({ draft, searchResults } = {}) {
  const cited = new Set();
  if (typeof draft === 'string') {
    const re = /[a-zA-Z][\w\-]*\/[\w\-\.]+(?:\/[\w\-\.]+)*/g;
    let m;
    while ((m = re.exec(draft)) !== null) {
      cited.add(m[0]);
    }
  }
  const known = new Set();
  if (Array.isArray(searchResults)) {
    for (const r of searchResults) {
      if (typeof r === 'string') known.add(r);
      else if (r && typeof r.path === 'string') known.add(r.path);
    }
  }
  const absent = [];
  for (const p of cited) {
    if (!known.has(p)) absent.push(p);
  }
  return absent;
}

// True when the implementation response is empty and the input fingerprint
// equals the previous attempt's fingerprint.
function isIdenticalRetry({ implementation, prevFingerprint, currentFingerprint } = {}) {
  const empty = typeof implementation !== 'string' || implementation.trim().length === 0;
  return empty && prevFingerprint === currentFingerprint;
}

// One bounded alternate grounding attempt via injected search and list functions.
// Emits the 'grounding-zero-hit' event name before each call so the event is
// always produced. Every error path returns a named action with a reason.
function recoverZeroHitGrounding({
  search,
  list,
  emitEvent,
  ids,
  groundingInputs,
  draft,
  prevFingerprint,
  currentFingerprint,
} = {}) {
  const emit = () => {
    if (typeof emitEvent !== 'function') return;
    try {
      emitEvent('grounding-zero-hit', { ids, groundingInputs });
    } catch {
      // swallow — caller decides
    }
  };

  emit();

  let hits = [];
  try {
    if (typeof search !== 'function') throw new Error('search not a function');
    const result = search({ ids, groundingInputs, draft });
    if (Array.isArray(result)) hits = result;
  } catch (err) {
    return { action: 'recover', reason: 'search-failed', ids, error: err && err.message };
  }

  if (Array.isArray(hits) && hits.length > 0) {
    return { action: 'grounded', ids, groundingInputs, hits };
  }

  emit();

  let listHits = [];
  try {
    if (typeof list !== 'function') throw new Error('list not a function');
    const result = list({ ids, groundingInputs, draft });
    if (Array.isArray(result)) listHits = result;
  } catch (err) {
    return { action: 'recover', reason: 'list-failed', ids, error: err && err.message };
  }

  if (Array.isArray(listHits) && listHits.length > 0) {
    return { action: 'grounded', ids, groundingInputs, hits: listHits };
  }

  return { action: 'recover', reason: 'zero-hits-exhausted', ids, groundingInputs };
}

module.exports = {
  decideGrounding,
  groundingFingerprint,
  checkDraftPaths,
  isIdenticalRetry,
  recoverZeroHitGrounding,
};
