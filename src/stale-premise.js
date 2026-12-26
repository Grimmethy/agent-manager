'use strict';

// Pure stale-premise report builder. Given the paths a task cites, reports which are missing and
// where each missing path may have moved. It does no I/O: the caller injects `exists(path)` and
// `ground(path)`. Deciding whether a premise is stale stays with the caller and human review.

function requireFunction(value, name) {
  if (typeof value !== 'function') {
    throw new TypeError(`buildStalePremiseReport: ${name} must be a function`);
  }
}

// -> { missing: string[], grounded: { path, location }[], text: string }
function buildStalePremiseReport({ citedPaths = [], exists, ground } = {}) {
  requireFunction(exists, 'exists');
  requireFunction(ground, 'ground');

  const seen = new Set();
  const missing = [];
  for (const p of citedPaths) {
    if (seen.has(p)) continue;
    seen.add(p);
    if (!exists(p)) missing.push(p);
  }

  const grounded = missing.map((p) => {
    const found = ground(p);
    return { path: p, location: found === undefined ? null : found };
  });

  const text = grounded
    .map(({ path, location }) =>
      location === null ? `${path}: not found` : `${path}: found at ${location}`)
    .join('\n');

  return { missing, grounded, text };
}

module.exports = { buildStalePremiseReport };
