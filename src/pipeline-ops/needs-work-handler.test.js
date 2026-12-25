'use strict';
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');

// Stub the capability gate before the handler loads, so the test does not depend on the node registry on disk.
const caps = require('../node-capabilities');
mock.method(caps, 'isReviewCapable', () => true);
const { handleNeedsWork } = require('./needs-work-handler');

const NODE = { id: 'test-node' };

test('a suggested change with an unimplemented verifier does not merge', async () => {
  const claim = {
    retryCount: 0,
    workingBranch: 'agent/test-branch',
    reviews: [{ qualityScore: 1, suggestedChanges: 'diff --git a/x b/x' }],
  };
  const result = await handleNeedsWork({ taskId: 'T1', claim, node: NODE, env: {} });
  assert.notEqual(result.action, 'merge');
  assert.equal(result.action, 'retry');
  assert.equal(result.reason, 'apply failed');
});

test('no suggested change returns block', async () => {
  const claim = {
    retryCount: 0,
    workingBranch: 'agent/test-branch',
    reviews: [{ qualityScore: 1 }],
  };
  const result = await handleNeedsWork({ taskId: 'T2', claim, node: NODE, env: {} });
  assert.equal(result.action, 'block');
  assert.equal(result.reason, 'no review with suggested changes found');
});
