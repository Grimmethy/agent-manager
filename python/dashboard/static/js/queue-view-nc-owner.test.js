'use strict';

const test = require('node:test');
const assert = require('node:assert');
const QueueView = require('./queue-view.js');

const parked = {
  premiumPriority: true,
  ncTriageDecision: 'leave-for-human',
  ncTriageReviewedAt: '2026-11-02T19:14:00.000Z',
};

test('a parked premium with no ask says waiting on owner since the triage date', () => {
  assert.strictEqual(QueueView.ncOwnerStatus({ ...parked, ncOwnerAskState: null }), 'waiting on owner since 2026-11-02');
});

test('a sent ask says asked owner with the ask date', () => {
  const rec = { ...parked, ncOwnerAskState: 'sent', ncOwnerAskedAt: '2026-11-03T08:00:00.000Z' };
  assert.strictEqual(QueueView.ncOwnerStatus(rec), 'asked owner 2026-11-03');
});

test('a pending ask says question not confirmed', () => {
  assert.strictEqual(QueueView.ncOwnerStatus({ ...parked, ncOwnerAskState: 'pending' }), 'question not confirmed');
});

test('a failed ask says ask failed', () => {
  assert.strictEqual(QueueView.ncOwnerStatus({ ...parked, ncOwnerAskState: 'failed' }), 'ask failed');
});

test('a non-premium or non-parked record gets no status line', () => {
  assert.strictEqual(QueueView.ncOwnerStatus({ ...parked, premiumPriority: false }), '');
  assert.strictEqual(QueueView.ncOwnerStatus({ ...parked, ncTriageDecision: 'requeue' }), '');
});
