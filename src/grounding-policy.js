'use strict';

// Pure grounding policy: no I/O, no model calls.

const GROUNDING_STRATEGIES = Object.freeze(['as-given', 'widened', 'directory-listing']);

const EMPTY_IMPLEMENT_LABEL = 'grounding-exhausted: review';

// Citation tokens: a path with at least one directory separator and an extension,
// optionally followed by :line or :start-end. Bare filenames without a slash are not matched.
const CITATION_RE = /(?<![\w/.-])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]+)(?::\d+(?:-\d+)?)?(?![\w/-]|\.\w)/g;

function normalizePath(p) {
  return String(p).replace(/^\.\//, '');
}

function nextGroundingStrategy(prevId) {
  const idx = GROUNDING_STRATEGIES.indexOf(prevId);
  if (idx === -1) {
    throw new Error(`unknown grounding strategy: ${String(prevId)}`);
  }
  return idx + 1 < GROUNDING_STRATEGIES.length ? GROUNDING_STRATEGIES[idx + 1] : null;
}

function advanceForRequeue(task) {
  if (!task || task.lastGroundingEmpty !== true) return task;
  const next = task.groundingStrategy == null
    ? GROUNDING_STRATEGIES[0]
    : nextGroundingStrategy(task.groundingStrategy);
  return { ...task, groundingStrategy: next };
}

function runWithGroundingFallback(search, task) {
  if (typeof search !== 'function') {
    throw new TypeError('search must be a function');
  }
  let hits = [];
  let groundingStrategy = GROUNDING_STRATEGIES[0];
  for (const id of GROUNDING_STRATEGIES) {
    groundingStrategy = id;
    hits = search(id, task) || [];
    if (hits.length > 0) break;
  }
  return { hits, groundingStrategy, groundingHitCount: hits.length };
}

function classifyEmptyImplement({ implementResponse, groundingHitCount } = {}) {
  const empty = implementResponse == null || String(implementResponse).trim() === '';
  return empty && groundingHitCount === 0 ? EMPTY_IMPLEMENT_LABEL : null;
}

function stripUnsupportedCitations(draft, searchPaths) {
  const removedPaths = [];
  if (typeof draft !== 'string') return { draft, removedPaths };
  const allowed = new Set(Array.from(searchPaths || [], normalizePath));
  const out = draft.replace(CITATION_RE, (match, p) => {
    const key = normalizePath(p);
    if (allowed.has(key)) return match;
    if (!removedPaths.includes(key)) removedPaths.push(key);
    return '[unsupported citation removed]';
  });
  return { draft: out, removedPaths };
}

module.exports = {
  GROUNDING_STRATEGIES,
  nextGroundingStrategy,
  advanceForRequeue,
  runWithGroundingFallback,
  classifyEmptyImplement,
  stripUnsupportedCitations,
};
