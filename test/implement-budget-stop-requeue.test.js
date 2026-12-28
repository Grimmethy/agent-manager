'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { decideBudgetStop, buildContinuationContext } = require('../src/budget-stop-policy.js');

test('decideBudgetStop requeues with prior count plus one, with no cap', () => {
  const cases = [[0, 1], [2, 3], [5, 6], [100, 101], [undefined, 1]];
  for (const [prior, expected] of cases) {
    assert.deepStrictEqual(decideBudgetStop(prior, {}), { action: 'requeue', earlyStops: expected });
  }
});

test('buildContinuationContext includes remaining work and is never empty', () => {
  const sample = 'Finish the migration of the parser';
  assert.ok(buildContinuationContext(sample).includes(sample));
  const empty = buildContinuationContext('');
  assert.ok(typeof empty === 'string' && empty.length > 0);
});
