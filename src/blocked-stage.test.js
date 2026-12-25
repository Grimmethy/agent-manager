'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { stampBlockedStage, clearBlockedStage } = require('./blocked-stage.js');

test('stampBlockedStage replaces a prior review value with apply', () => {
  const task = { id: 't1', blockedStage: 'review' };
  const out = stampBlockedStage(task, 'apply');
  assert.equal(out.blockedStage, 'apply');
});

test('clearBlockedStage removes the blockedStage key and keeps other fields', () => {
  const task = { id: 't1', title: 'x', blockedStage: 'apply' };
  const out = clearBlockedStage(task);
  assert.equal(Object.hasOwn(out, 'blockedStage'), false);
  assert.equal(out.id, 't1');
  assert.equal(out.title, 'x');
});

test('neither helper mutates its input', () => {
  const task = { id: 't1', blockedStage: 'review' };
  const snapshot = structuredClone(task);
  const stamped = stampBlockedStage(task, 'apply');
  assert.deepEqual(task, snapshot);
  assert.notEqual(stamped, task);
  const cleared = clearBlockedStage(task);
  assert.deepEqual(task, snapshot);
  assert.notEqual(cleared, task);
});
