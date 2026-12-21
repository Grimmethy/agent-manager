'use strict';
// FF-19: critical-first apply order. In-memory only: the critical predicate is injected, so no queue, git or model is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const { orderCriticalFirst } = require('../src/apply-order.js');

test('no critical items: the order is unchanged', () => {
  const files = ['a.json', 'b.json', 'c.json'];
  const { order, reason } = orderCriticalFirst(files, () => false);
  assert.deepEqual(order, ['a.json', 'b.json', 'c.json']);
  assert.equal(reason, null);
});

test('critical items come first and each group keeps its filename order', () => {
  const files = ['a.json', 'b.json', 'c.json', 'd.json'];
  const critical = new Set(['b.json', 'd.json']);
  const { order, reason } = orderCriticalFirst(files, (f) => critical.has(f));
  assert.deepEqual(order, ['b.json', 'd.json', 'a.json', 'c.json']);
  assert.equal(reason, null);
});

test('a failing critical read keeps the input order and returns the reason', () => {
  const files = ['a.json', 'b.json'];
  const { order, reason } = orderCriticalFirst(files, () => { throw new Error('boom'); });
  assert.deepEqual(order, ['a.json', 'b.json']);
  assert.match(reason, /boom/);
});
