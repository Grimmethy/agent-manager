'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { extractRequestObjectTokens } = require('../src/request-object-tokens.js');
const { adhocNoChangesClaimProblem } = require('../src/adhoc-diff-sanity.js');

// Stubs arch-import-fetch.js's fetchForQueries for the duration of fn(), via require-cache
// substitution. adhocNoChangesClaimProblem requires that module lazily, so this is the only
// way to control its grep result without touching the real repo.
function withStubbedFetchForQueries(hits, fn) {
  const key = require.resolve('../src/arch-import-fetch.js');
  const real = require.cache[key];
  require.cache[key] = { id: key, filename: key, loaded: true, exports: { fetchForQueries: () => ({ hits }) } };
  try {
    return fn();
  } finally {
    if (real) require.cache[key] = real; else delete require.cache[key];
  }
}

test('a quoted phrase and a camelCase identifier are both extracted as tokens', () => {
  const toks = extractRequestObjectTokens('Wire up "the spec doc" and call renderJobListTab() from the panel.');
  assert.ok(toks.includes('the spec doc'), JSON.stringify(toks));
  assert.ok(toks.includes('renderJobListTab'), JSON.stringify(toks));
});

test('a request naming a function absent from the repo is ungrounded-named-object', () => {
  const task = {
    source: 'manual',
    promptContext: { rawText: 'Make computeQuotaWindow() return the rolling window for the quota.' },
  };
  const summary = 'Already covered:\n- nothing in the repo matches -- src/quota.js:none';
  const p = withStubbedFetchForQueries([], () => adhocNoChangesClaimProblem(task, summary));
  assert.ok(p, 'expected a problem, got null');
  assert.equal(p.code, 'ungrounded-named-object');
});
