'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { positionCriticalList } = require('./critical-state.js');

test('positions run 1..N oldest setAt first, whatever the file order', () => {
  const items = [
    { type: 'task', id: 'T-new', setAt: '2026-12-03T10:00:00.000Z' },
    { type: 'task', id: 'T-old', setAt: '2026-12-01T10:00:00.000Z' },
    { type: 'task', id: 'T-mid', setAt: '2026-12-02T10:00:00.000Z' },
  ];
  const out = positionCriticalList(items);
  assert.deepEqual(out.map((i) => i.id), ['T-old', 'T-mid', 'T-new']);
  assert.deepEqual(out.map((i) => i.position), [1, 2, 3]);
});

test('after a clear the rest renumber from 1 with no gap', () => {
  const items = [
    { type: 'task', id: 'A', setAt: '2026-12-01T00:00:00.000Z' },
    { type: 'task', id: 'B', setAt: '2026-12-02T00:00:00.000Z' },
    { type: 'task', id: 'C', setAt: '2026-12-03T00:00:00.000Z' },
  ];
  const afterClear = items.filter((i) => i.id !== 'A');
  assert.deepEqual(positionCriticalList(afterClear).map((i) => [i.id, i.position]), [['B', 1], ['C', 2]]);
});

test('an item with a missing or unreadable setAt comes last, others keep their order', () => {
  const items = [
    { type: 'task', id: 'NOTIME', setAt: null },
    { type: 'task', id: 'LATE', setAt: '2026-12-05T00:00:00.000Z' },
    { type: 'task', id: 'BAD', setAt: 'not a date' },
    { type: 'task', id: 'EARLY', setAt: '2026-12-01T00:00:00.000Z' },
  ];
  const out = positionCriticalList(items);
  assert.deepEqual(out.map((i) => i.id), ['EARLY', 'LATE', 'NOTIME', 'BAD']);
  assert.deepEqual(out.map((i) => i.position), [1, 2, 3, 4]);
});

test('the input array and its items are not changed', () => {
  const items = [{ type: 'task', id: 'X', setAt: '2026-12-02T00:00:00.000Z' }];
  const out = positionCriticalList(items);
  assert.equal(items[0].position, undefined);
  assert.equal(out[0].position, 1);
});
