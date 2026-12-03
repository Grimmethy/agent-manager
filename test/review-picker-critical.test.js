'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { orderReviewItems } = require('../src/review-picker.js');

const home = { project: 'home', id: 'H-1', hubId: null, tier: 'premium', mtime: 1 };
const critical = { project: 'lend', id: 'HUB0145-01', hubId: null, tier: 'standard', mtime: 5 };
const piece = { project: 'lend', id: 'HUB0145-01-02', hubId: 'HUB0145-01', tier: 'standard', mtime: 2 };
const third = { project: 'third', id: 'T-1', hubId: null, tier: 'premium', mtime: 3 };
const dupId = { project: 'third', id: 'H-1', hubId: null, tier: 'standard', mtime: 4 };
const items = [critical, piece, home, third, dupId];
const baseline = [home, third, piece, dupId, critical];
const critSlot = { type: 'task', id: 'HUB0145-01', setAt: null, setBy: null };

test('critical item and its hub piece come first', () => {
  assert.deepStrictEqual(orderReviewItems(items, critSlot), [piece, critical, home, third, dupId]);
});

test('empty slot returns baseline mtime and tier order', () => {
  assert.deepStrictEqual(orderReviewItems(items, null), baseline);
});

test('slot naming a task with no review item falls through to baseline', () => {
  assert.deepStrictEqual(orderReviewItems(items, { type: 'task', id: 'NOPE-1' }), baseline);
});

test('output length equals input length', () => {
  assert.strictEqual(orderReviewItems(items, critSlot).length, items.length);
});

test('same item id in two projects stays distinct', () => {
  const out = orderReviewItems(items, critSlot);
  assert.strictEqual(out.filter((i) => i.id === 'H-1').length, 2);
  assert.ok(out.includes(home) && out.includes(dupId));
});

test('hub piece of the same hub id in another project is not critical', () => {
  const other = { project: 'third', id: 'X-9', hubId: 'HUB0145-01', tier: 'standard', mtime: 0 };
  const borrowed = { project: 'lend', id: 'HUB0145-01', hubId: null, tier: 'standard', mtime: 5 };
  assert.deepStrictEqual(orderReviewItems([other, borrowed], critSlot), [borrowed, other]);
});

test('input array is not mutated', () => {
  const snap = JSON.stringify(items);
  orderReviewItems(items, critSlot);
  assert.strictEqual(JSON.stringify(items), snap);
});
