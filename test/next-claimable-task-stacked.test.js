'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isStackGated } = require('../src/next-claimable-task.js');

// Injected applied lookup: a sibling is applied when its name is in the applied set.
const lookupFrom = (appliedIds) => (s) => appliedIds.has(s.id);

const piece = (id, seq, branch = 'agent/decompose-x') => ({ id, stacked: { branch, seq } });

test('an unstacked task is not gated', () => {
  const task = { id: 'A' };
  assert.equal(isStackGated(task, [piece('B', 1)], lookupFrom(new Set())), false);
});

test('seq 1 is not gated', () => {
  const task = piece('A', 1);
  assert.equal(isStackGated(task, [], lookupFrom(new Set())), false);
});

test('seq 2 is gated while seq 1 is unapplied and not gated once seq 1 is applied', () => {
  const task = piece('B', 2);
  const sibs = [piece('A', 1)];
  assert.equal(isStackGated(task, sibs, lookupFrom(new Set())), true);
  assert.equal(isStackGated(task, sibs, lookupFrom(new Set(['A']))), false);
});

test('seq 3 is gated while seq 2 is unapplied even if seq 1 is applied', () => {
  const task = piece('C', 3);
  const sibs = [piece('A', 1), piece('B', 2)];
  assert.equal(isStackGated(task, sibs, lookupFrom(new Set(['A']))), true);
  assert.equal(isStackGated(task, sibs, lookupFrom(new Set(['A', 'B']))), false);
});

test('a predecessor with a missing applied record gates the task', () => {
  const task = piece('B', 2);
  const sibs = [piece('A', 1)];
  // The lookup returns null for A (no applied record) -> fail closed.
  assert.equal(isStackGated(task, sibs, () => null), true);
});

test('siblings on a different branch do not gate', () => {
  const task = piece('B', 2, 'agent/decompose-x');
  const sibs = [piece('A', 1, 'agent/decompose-y')];
  assert.equal(isStackGated(task, sibs, lookupFrom(new Set())), false);
});
