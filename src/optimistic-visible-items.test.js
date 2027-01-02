'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { visibleItems } = require('./optimistic-visible-items.js');

const hasRealContent = (r) => Array.isArray(r.revisions) && r.revisions.length >= 1;

test('an accepted id with no persisted record appears as a placeholder', () => {
  const observed = new Map([['a', 1000]]);
  const out = visibleItems([], observed, { hasRealContent });
  assert.deepEqual(out, [{ id: 'a', state: 'accepted', placeholder: true, startedAt: 1000 }]);
});

test('an id in both inputs appears once with the persisted record fields', () => {
  const observed = new Map([['x', 500]]);
  const persisted = [{ id: 'x', revisions: [{}], title: 'persisted' }];
  const out = visibleItems(persisted, observed, { hasRealContent });
  assert.equal(out.length, 1);
  assert.deepStrictEqual(out[0], persisted[0]);
  assert.equal(out[0].placeholder, undefined);
});

test('an empty draft with zero revisions is hidden and one with a revision is shown', () => {
  const persisted = [
    { id: 'd1', revisions: [] },
    { id: 'd2', revisions: [{ n: 1 }] },
  ];
  const out = visibleItems(persisted, new Map(), { hasRealContent });
  assert.deepEqual(out.map((r) => r.id), ['d2']);
});
