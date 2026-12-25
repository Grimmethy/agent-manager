'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { nextRequeueRecord } = require('../src/implement-requeue.js');

const TAG = 'budget-exhausted';

test('first requeue with no prior continuation gives 1/2 and no escalation', () => {
  const rec = nextRequeueRecord({ task: {}, tag: TAG, turnsUsed: 10 });
  assert.strictEqual(rec.count, 1);
  assert.strictEqual(rec.label, '1/2');
  assert.strictEqual(rec.limit, 2);
  assert.strictEqual(rec.escalate, false);
});

test('second requeue after continuation 1 gives 2/2 and escalates', () => {
  const rec = nextRequeueRecord({ task: { continuation: 1 }, tag: TAG, turnsUsed: 10 });
  assert.strictEqual(rec.count, 2);
  assert.strictEqual(rec.label, '2/2');
  assert.strictEqual(rec.escalate, true);
});

test('keepWork true gives keepWorktree true', () => {
  const rec = nextRequeueRecord({ task: {}, tag: TAG, turnsUsed: 5, keepWork: true });
  assert.strictEqual(rec.keepWorktree, true);
});

test('keepWork false or absent gives keepWorktree false', () => {
  assert.strictEqual(nextRequeueRecord({ task: {}, tag: TAG, turnsUsed: 5, keepWork: false }).keepWorktree, false);
  assert.strictEqual(nextRequeueRecord({ task: {}, tag: TAG, turnsUsed: 5 }).keepWorktree, false);
});

test('the stop tag is returned unchanged', () => {
  const rec = nextRequeueRecord({ task: {}, tag: 'some-tag', turnsUsed: 1 });
  assert.strictEqual(rec.tag, 'some-tag');
});

test('a high prior continuation is incremented by one, never reset', () => {
  const rec = nextRequeueRecord({ task: { continuation: 5 }, tag: TAG, turnsUsed: 10 });
  assert.strictEqual(rec.count, 6);
  assert.strictEqual(rec.label, '6/2');
  assert.strictEqual(rec.escalate, true);
});

test('a non-integer or negative continuation falls back to 0', () => {
  assert.strictEqual(nextRequeueRecord({ task: { continuation: '1' }, tag: TAG, turnsUsed: 1 }).count, 1);
  assert.strictEqual(nextRequeueRecord({ task: { continuation: -3 }, tag: TAG, turnsUsed: 1 }).count, 1);
});

test('the input task is not mutated', () => {
  const task = { continuation: 1, other: 'x' };
  const before = JSON.stringify(task);
  nextRequeueRecord({ task, tag: TAG, turnsUsed: 10, keepWork: true });
  assert.strictEqual(JSON.stringify(task), before);
});

test('a non-object task throws TypeError', () => {
  assert.throws(() => nextRequeueRecord({ task: null, tag: TAG, turnsUsed: 1 }), TypeError);
  assert.throws(() => nextRequeueRecord({ task: 'x', tag: TAG, turnsUsed: 1 }), TypeError);
});
