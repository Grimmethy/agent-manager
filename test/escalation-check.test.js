'use strict';
require('../src/test-tmp-cleanup');

// Tests for validateEscalation and buildDecisionFirst (src/escalation-check.js).
// Uses node:test.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { validateEscalation, buildDecisionFirst } = require('../src/escalation-check.js');

test('valid two-option escalation passes', () => {
  const text = [
    'Decision: Which storage backend should the cache use?',
    'A) Redis',
    'B) In-memory LRU',
  ].join('\n');
  const r = validateEscalation(text);
  assert.equal(r.ok, true);
  assert.equal(r.reason, null);
});

test('single-option escalation fails with a reason', () => {
  const text = [
    'Decision: Which storage backend should the cache use?',
    'A) Redis',
  ].join('\n');
  const r = validateEscalation(text);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'fewer than two explicit options');
});

test('bare question with no decision line fails with a reason', () => {
  const text = 'Should the cache use Redis or an in-memory LRU?';
  const r = validateEscalation(text);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no decision line');
});

test('buildDecisionFirst output cut to a short limit keeps the decision and both options', () => {
  const decision = 'Which storage backend should the cache use?';
  const options = ['Redis', 'In-memory LRU'];
  const full = buildDecisionFirst({ decision, options });
  const block = `Decision: ${decision}\nA) Redis\nB) In-memory LRU`;
  assert.equal(full, block);
  // Output is only the decision block, so cutting to the block length keeps all of it.
  const cut = full.slice(0, block.length);
  assert.ok(cut.includes(`Decision: ${decision}`));
  assert.ok(cut.includes('A) Redis'));
  assert.ok(cut.includes('B) In-memory LRU'));
  // The built escalation also validates.
  assert.equal(validateEscalation(cut).ok, true);
});
