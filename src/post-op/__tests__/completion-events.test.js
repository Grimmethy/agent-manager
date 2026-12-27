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
  const unsubscribe = subscribeFeatureCompleted((id) => seen.push(id));
  emitFeatureCompleted('f1');
  unsubscribe();
  emitFeatureCompleted('f2');
  assert.deepEqual(seen, ['f1']);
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
