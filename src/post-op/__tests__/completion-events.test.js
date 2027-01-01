'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { subscribeFeatureCompleted, emitFeatureCompleted, isCompletionTransition } = require('../completion-events.js');

test('isCompletionTransition is true only for not complete to complete', () => {
  assert.equal(isCompletionTransition('open', 'complete'), true);
  assert.equal(isCompletionTransition(undefined, 'complete'), true);
  assert.equal(isCompletionTransition('complete', 'complete'), false);
  assert.equal(isCompletionTransition('complete', 'open'), false);
  assert.equal(isCompletionTransition('open', 'open'), false);
});

test('emitFeatureCompleted calls each subscriber with the feature id, and unsubscribe stops it', () => {
  const seen = [];
  const unsubscribe = subscribeFeatureCompleted((payload) => seen.push(payload));
  emitFeatureCompleted('f1');
  unsubscribe();
  emitFeatureCompleted('f2');
  assert.equal(seen.length, 1, 'only one event received');
  assert.equal(seen[0].featureId, 'f1', 'featureId matches');
  assert.equal(seen[0].status, 'complete', 'status is complete');
  assert.equal(typeof seen[0].timestamp, 'string', 'timestamp is a string');
});

test('event payload includes featureId field', () => {
  let received = null;
  subscribeFeatureCompleted((payload) => { received = payload; });
  emitFeatureCompleted('test-feature');
  assert.ok(received !== null, 'subscriber was called');
  assert.equal(typeof received.featureId, 'string', 'featureId is a string');
  assert.equal(received.featureId, 'test-feature', 'featureId matches');
});

test('event payload includes status field', () => {
  let received = null;
  subscribeFeatureCompleted((payload) => { received = payload; });
  emitFeatureCompleted('test-feature');
  assert.ok(received !== null, 'subscriber was called');
  assert.equal(typeof received.status, 'string', 'status is a string');
  assert.equal(received.status, 'complete', 'status is complete');
});

test('event payload includes timestamp field', () => {
  let received = null;
  subscribeFeatureCompleted((payload) => { received = payload; });
  const before = Date.now();
  emitFeatureCompleted('test-feature');
  const after = Date.now();
  assert.ok(received !== null, 'subscriber was called');
  assert.equal(typeof received.timestamp, 'string', 'timestamp is a string');
  const ts = new Date(received.timestamp).getTime();
  assert.ok(ts >= before && ts <= after, 'timestamp is within expected range');
});

test('no timer is started by emit or subscribe', () => {
  const timerCalls = [];
  const names = ['setInterval', 'setTimeout'];
  const originals = {};
  for (const name of names) {
    originals[name] = globalThis[name];
    globalThis[name] = (...args) => {
      timerCalls.push(name);
      return originals[name](...args);
    };
  }
  try {
    const unsubscribe = subscribeFeatureCompleted(() => {});
    emitFeatureCompleted('f1');
    unsubscribe();
  } finally {
    for (const name of names) globalThis[name] = originals[name];
  }
  assert.deepEqual(timerCalls, []);
});

// Loads a fresh module instance so listener state from other tests cannot leak in.
function loadFreshModule() {
  const modPath = require.resolve('../completion-events.js');
  delete require.cache[modPath];
  return require(modPath);
}

test('hasFeatureCompletedListener is false before any subscribe', () => {
  const mod = loadFreshModule();
  assert.equal(mod.hasFeatureCompletedListener(), false);
});

test('hasFeatureCompletedListener is true after one subscribe', () => {
  const mod = loadFreshModule();
  mod.subscribeFeatureCompleted(() => {});
  assert.equal(mod.hasFeatureCompletedListener(), true);
});
