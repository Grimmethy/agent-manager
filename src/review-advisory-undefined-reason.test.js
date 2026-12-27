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
