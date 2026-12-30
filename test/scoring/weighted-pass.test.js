'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { weightedPass } = require('../../src/scoring/weighted-pass');

test('fraction equals passed weight divided by total weight for mixed weights', () => {
  const result = weightedPass(
    [
      { passed: true, weight: 2 },
      { passed: false, weight: 3 },
      { passed: true, weight: 5 },
    ],
    { defaultWeight: 1 },
  );
  assert.equal(result.fraction, 7 / 10);
  assert.deepEqual(result.defaulted, []);
});

test('one failing high-weight criterion outweighs several passing lower-weight criteria', () => {
  const result = weightedPass(
    [
      { passed: false, weight: 10 },
      { passed: true, weight: 1 },
      { passed: true, weight: 1 },
      { passed: true, weight: 1 },
    ],
    { defaultWeight: 1 },
  );
  assert.ok(result.fraction < 0.5, `expected fraction below 0.5, got ${result.fraction}`);
  assert.equal(result.fraction, 3 / 13);
});

test('equal weights give passed count divided by total count for pattern T,F,T,T', () => {
  const result = weightedPass(
    [
      { passed: true, weight: 1 },
      { passed: false, weight: 1 },
      { passed: true, weight: 1 },
      { passed: true, weight: 1 },
    ],
    { defaultWeight: 1 },
  );
  assert.equal(result.fraction, 3 / 4);
});

test('equal weights give passed count divided by total count for pattern F,F,T', () => {
  const result = weightedPass(
    [
      { passed: false, weight: 1 },
      { passed: false, weight: 1 },
      { passed: true, weight: 1 },
    ],
    { defaultWeight: 1 },
  );
  assert.equal(result.fraction, 1 / 3);
});

test('empty input returns no_verdict with reason empty', () => {
  assert.deepEqual(weightedPass([], { defaultWeight: 1 }), {
    verdict: 'no_verdict',
    reason: 'empty',
  });
});

test('all-zero weights return no_verdict with reason zero_weight', () => {
  assert.deepEqual(
    weightedPass(
      [
        { passed: true, weight: 0 },
        { passed: false, weight: 0 },
      ],
      { defaultWeight: 1 },
    ),
    { verdict: 'no_verdict', reason: 'zero_weight' },
  );
});

test('negative weight throws TypeError', () => {
  assert.throws(
    () =>
      weightedPass(
        [
          { passed: true, weight: 1 },
          { passed: false, weight: -2 },
        ],
        { defaultWeight: 1 },
      ),
    TypeError,
  );
});

test('non-numeric weight throws TypeError', () => {
  assert.throws(
    () => weightedPass([{ passed: true, weight: 'heavy' }], { defaultWeight: 1 }),
    TypeError,
  );
  assert.throws(
    () => weightedPass([{ passed: true, weight: null }], { defaultWeight: 1 }),
    TypeError,
  );
});

test('missing weight uses defaultWeight and its index appears in defaulted', () => {
  const result = weightedPass(
    [
      { passed: true },
      { passed: false, weight: 2 },
    ],
    { defaultWeight: 1 },
  );
  assert.deepEqual(result.defaulted, [0]);
  assert.equal(result.fraction, 1 / 3);
});
