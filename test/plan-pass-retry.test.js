'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  STRATEGIES,
  detectDegeneratePlan,
  getNextRetryStrategy,
  buildRetryPrompt,
} = require('../src/planner/plan-pass-retry.js');

const COMPLETE = 'Step one: read the file. Step two: edit the function. Step three: run the tests and confirm they pass. '.repeat(4).trim();

test('detectDegeneratePlan: blank plan is empty', () => {
  assert.equal(detectDegeneratePlan('   ', 1000), 'empty');
  assert.equal(detectDegeneratePlan('', 1000), 'empty');
});

test('detectDegeneratePlan: plan ending mid-sentence is truncated', () => {
  assert.equal(detectDegeneratePlan(COMPLETE + ' and then we', 1000), 'truncated');
});

test('detectDegeneratePlan: short plan is too-short', () => {
  assert.equal(detectDegeneratePlan('Do the thing.', 1000), 'too-short');
});

test('detectDegeneratePlan: complete plan returns null', () => {
  assert.equal(detectDegeneratePlan(COMPLETE, 1000), null);
});

test('getNextRetryStrategy: rotates through four distinct strategies then null', () => {
  const tried = [];
  const seen = [];
  for (let i = 1; i <= 4; i++) {
    const s = getNextRetryStrategy(i, tried);
    assert.notEqual(s, null);
    assert.ok(!seen.includes(s), 'strategy repeated: ' + s);
    seen.push(s);
    tried.push(s);
  }
  assert.equal(getNextRetryStrategy(5, tried), null);
  assert.deepEqual(seen, [...STRATEGIES]);
});

test('getNextRetryStrategy: rejects invalid arguments', () => {
  assert.throws(() => getNextRetryStrategy(0, []), TypeError);
  assert.throws(() => getNextRetryStrategy(1.5, []), TypeError);
  assert.throws(() => getNextRetryStrategy(1, 'baseline'), TypeError);
});

test('STRATEGIES: exact values in order and frozen', () => {
  assert.deepEqual([...STRATEGIES], ['baseline', 'reduced-output', 'split-scope', 'temperature-plus-reduced']);
  assert.ok(Object.isFrozen(STRATEGIES));
});

test('buildRetryPrompt: non-empty string for each failure type and unknown', () => {
  for (const t of ['empty', 'truncated', 'too-short', 'something-else']) {
    const p = buildRetryPrompt(t);
    assert.equal(typeof p, 'string');
    assert.ok(p.length > 0, 'empty prompt for ' + t);
  }
});
