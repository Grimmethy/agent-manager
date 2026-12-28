'use strict';
// Undefined-after-removal block reason: the count and the not-listed note must come from the true total, not the capped uses array (8 kept).

process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || require('node:os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_PIPELINE_DIR || require('node:os').tmpdir();
const test = require('node:test');
const assert = require('node:assert/strict');
const { summariseUndefinedRemoval, undefinedRemovalBlockReason } = require('./review-advisory-checks.js');

function uses(n) {
  return Array.from({ length: n }, (_, i) => ({ file: `src/f${i}.js`, name: `name${i}`, lines: [{ line: i + 1, text: `use name${i}` }] }));
}

test('12 stale names: reason states 12 name(s) and says 4 more are not listed', () => {
  const summary = summariseUndefinedRemoval({ uses: uses(12), considered: 12 });
  const reason = undefinedRemovalBlockReason(summary);
  assert.match(reason, /deletes the declaration of 12 name\(s\)/);
  assert.doesNotMatch(reason, /of 8 name\(s\)/);
  assert.match(reason, /\(and 4 more not listed here\)/);
});

test('3 uses, all retained: reason states 3 name(s) with no not-listed note', () => {
  const summary = summariseUndefinedRemoval({ uses: uses(3), considered: 3 });
  const reason = undefinedRemovalBlockReason(summary);
  assert.match(reason, /deletes the declaration of 3 name\(s\)/);
  assert.doesNotMatch(reason, /not listed here/);
});

test('9 uses (one past the 8-item cap): reason states 9 name(s) and says 1 more is not listed', () => {
  const summary = summariseUndefinedRemoval({ uses: uses(9), considered: 9 });
  const reason = undefinedRemovalBlockReason(summary);
  assert.match(reason, /deletes the declaration of 9 name\(s\)/);
  assert.match(reason, /\(and 1 more not listed here\)/);
});

test('exactly 8 uses (at the cap): reason states 8 name(s) with no not-listed note', () => {
  const summary = summariseUndefinedRemoval({ uses: uses(8), considered: 8 });
  const reason = undefinedRemovalBlockReason(summary);
  assert.match(reason, /deletes the declaration of 8 name\(s\)/);
  assert.doesNotMatch(reason, /not listed here/);
});

test('12 uses with considered 20: reason counts from the true total (12), not considered', () => {
  const summary = summariseUndefinedRemoval({ uses: uses(12), considered: 20 });
  const reason = undefinedRemovalBlockReason(summary);
  assert.match(reason, /deletes the declaration of 12 name\(s\)/);
  assert.doesNotMatch(reason, /of 20 name\(s\)/);
  assert.match(reason, /\(and 4 more not listed here\)/);
});
