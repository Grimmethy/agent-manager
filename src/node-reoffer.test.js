'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { decideHeldOffer } = require('./node-reoffer.js');

const base = { busy: false, nodeBlockedCount: 0, maxNodeBlocks: 2, latestRequeueAt: null, latestReturnAt: '2026-12-01T10:00:00.000Z' };

test('a requeue newer than the return is offered as reoffer', () => {
  const r = decideHeldOffer({ ...base, latestRequeueAt: '2026-12-02T10:00:00.000Z' });
  assert.deepEqual(r, { offer: true, reason: 'reoffer' });
});

test('no requeue newer than the return is not offered', () => {
  assert.deepEqual(decideHeldOffer({ ...base, latestRequeueAt: '2026-11-30T10:00:00.000Z' }), { offer: false, reason: 'no-newer-requeue' });
  assert.deepEqual(decideHeldOffer({ ...base, latestRequeueAt: null }), { offer: false, reason: 'no-newer-requeue' });
});

test('a requeue equal to the return is not newer', () => {
  assert.deepEqual(decideHeldOffer({ ...base, latestRequeueAt: base.latestReturnAt }), { offer: false, reason: 'no-newer-requeue' });
});

test('busy hides the task even when the block count is at the limit', () => {
  const r = decideHeldOffer({ ...base, busy: true, nodeBlockedCount: 2, latestRequeueAt: '2026-12-02T10:00:00.000Z' });
  assert.deepEqual(r, { offer: false, reason: 'node-working' });
});

test('block count at maxNodeBlocks hides the task when not busy', () => {
  const r = decideHeldOffer({ ...base, nodeBlockedCount: 2, latestRequeueAt: '2026-12-02T10:00:00.000Z' });
  assert.deepEqual(r, { offer: false, reason: 'node-blocked-limit' });
});

test('a block count below the limit does not hide the task', () => {
  const r = decideHeldOffer({ ...base, nodeBlockedCount: 1, latestRequeueAt: '2026-12-02T10:00:00.000Z' });
  assert.deepEqual(r, { offer: true, reason: 'reoffer' });
});

test('an unreadable return time hides the task', () => {
  assert.deepEqual(decideHeldOffer({ ...base, latestReturnAt: null }), { offer: false, reason: 'return-time-unreadable' });
  assert.deepEqual(decideHeldOffer({ ...base, latestReturnAt: 'not a date' }), { offer: false, reason: 'return-time-unreadable' });
});

test('an unreadable requeue time does not offer the task', () => {
  const r = decideHeldOffer({ ...base, latestRequeueAt: 'garbage' });
  assert.deepEqual(r, { offer: false, reason: 'no-newer-requeue' });
});

test('the function does not throw on empty input', () => {
  assert.deepEqual(decideHeldOffer(), { offer: false, reason: 'return-time-unreadable' });
});
