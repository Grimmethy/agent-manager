'use strict';

// Tests for promoteAdhoc (src/node-promote-adhoc.js): a pure function, so these tests do no I/O.
// node:test / node:assert only.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { promoteAdhoc } = require('./node-promote-adhoc.js');

const NODE = 'node-a';

function rec(id, fields = {}) {
  return { id, leasedTo: NODE, dependsOn: [], dependsOnResolved: true, ...fields };
}

test('a promotable record moves from adhoc to pending once', () => {
  const state = { adhoc: [rec('task-x')], pending: [], blocked: [] };
  const out = promoteAdhoc(NODE, state);
  assert.deepStrictEqual(out.pending.map((r) => r.id), ['task-x']);
  assert.deepStrictEqual(out.adhoc, []);
});

test('a second call produces no duplicate id in pending', () => {
  const state = { adhoc: [rec('task-x')], pending: [], blocked: [] };
  const once = promoteAdhoc(NODE, state);
  const twice = promoteAdhoc(NODE, { ...once, adhoc: [rec('task-x')] });
  assert.deepStrictEqual(twice.pending.map((r) => r.id), ['task-x']);
  assert.deepStrictEqual(twice.adhoc, []);
});

test('a wrong leasedTo, dependsOnResolved false, or non-empty dependsOn leaves pending unchanged', () => {
  const pending = [rec('task-p')];
  const state = {
    adhoc: [
      rec('wrong-lease', { leasedTo: 'node-b' }),
      rec('unresolved', { dependsOnResolved: false }),
      rec('has-deps', { dependsOn: ['dep-1'] }),
    ],
    pending,
    blocked: [],
  };
  const out = promoteAdhoc(NODE, state);
  assert.deepStrictEqual(out.pending, pending);
});

test('the verified object shape with empty ids is promotable', () => {
  const state = {
    adhoc: [rec('task-o', { dependsOnResolved: { ids: [], checkedAt: 1 } })],
    pending: [],
    blocked: [],
  };
  const out = promoteAdhoc(NODE, state);
  assert.deepStrictEqual(out.pending.map((r) => r.id), ['task-o']);
});

test('the blocked input is deep-equal before and after, and the input is not mutated', () => {
  const blocked = [{ id: 'blk-1', leasedTo: NODE, dependsOnResolved: true }];
  const state = { adhoc: [rec('task-x')], pending: [], blocked };
  const before = JSON.stringify(state);
  const out = promoteAdhoc(NODE, state);
  assert.deepStrictEqual(out.blocked, JSON.parse(JSON.stringify(blocked)));
  assert.strictEqual(JSON.stringify(state), before);
});
