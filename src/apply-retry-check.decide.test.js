'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { decideApplyRetry } = require('./apply-retry-check.js');

test('non-apply stages are skipped', () => {
  assert.equal(decideApplyRetry({ blockedStage: 'review', applyRetryCount: 0 }), 'skip');
  assert.equal(decideApplyRetry({ blockedStage: undefined, applyRetryCount: 5 }), 'skip');
});

test('apply stage requeues below the cap and exhausts at the cap', () => {
  assert.equal(decideApplyRetry({ blockedStage: 'apply', applyRetryCount: 0 }), 'requeue');
  assert.equal(decideApplyRetry({ blockedStage: 'apply', applyRetryCount: 1 }), 'requeue');
  assert.equal(decideApplyRetry({ blockedStage: 'apply', applyRetryCount: 2 }), 'exhaust');
  assert.equal(decideApplyRetry({ blockedStage: 'apply', applyRetryCount: 9 }), 'exhaust');
});

test('result depends only on the two arguments, not extra task fields', () => {
  const bare = decideApplyRetry({ blockedStage: 'apply', applyRetryCount: 1 });
  const withExtras = decideApplyRetry({ blockedStage: 'apply', applyRetryCount: 1, id: 'x', blockedReason: 'y' });
  assert.equal(bare, withExtras);
  assert.equal(bare, 'requeue');
});
