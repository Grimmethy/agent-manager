'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { order } = require('./response-queue.js');

test('order keeps an existing reason on an unstamped item (unreadable question)', () => {
  const items = [{ id: 'q1', where: 'x.json', unreadable: true, reason: 'bad json' }];
  const out = order(items);
  assert.equal(out.length, 1);
  assert.equal(out[0].reason, 'bad json');
  assert.equal(out[0].waitingSince, null);
  assert.equal(out[0].position, 1);
});

test('order gives an unstamped item with no reason the no-waiting-since reason', () => {
  const out = order([{ kind: 'question', id: 'q2' }]);
  assert.equal(out.length, 1);
  assert.equal(out[0].reason, 'no-waiting-since');
  assert.equal(out[0].waitingSince, null);
});
