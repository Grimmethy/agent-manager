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

test('a verifier reporting not-implemented blocks instead of retrying', async () => {
  const claim = {
    retryCount: 0,
    workingBranch: 'agent/test-branch',
    reviews: [{ qualityScore: 1, suggestedChanges: 'diff --git a/x b/x' }],
  };
  const deps = {
    applySuggestedChanges: async () => ({ success: true }),
    runVerification: async () => ({ success: false, reason: 'verifier not implemented' }),
  };
  const result = await handleNeedsWork({ taskId: 'T3', claim, node: NODE, env: {}, deps });
  assert.equal(result.action, 'block');
  assert.equal(result.reason, 'verification not implemented');
});

test('a verification failure retries with the next review feedback', async () => {
  const claim = {
    retryCount: 0,
    workingBranch: 'agent/test-branch',
    reviews: [
      { qualityScore: 1, suggestedChanges: 'diff --git a/a b/a', feedback: 'first' },
      { qualityScore: 2, suggestedChanges: 'diff --git a/b b/b', feedback: 'second' },
    ],
  };
  const deps = {
    applySuggestedChanges: async () => ({ success: true }),
    runVerification: async () => ({ success: false, reason: 'lint failed' }),
  };
  const result = await handleNeedsWork({ taskId: 'T4', claim, node: NODE, env: {}, deps });
  assert.equal(result.action, 'retry');
  assert.equal(result.reason, 'verification failed');
  assert.equal(result.retryCount, 1);
  assert.equal(result.feedback, 'second');
});

test('a passing verifier merges', async () => {
  const claim = {
    retryCount: 0,
    workingBranch: 'agent/test-branch',
    reviews: [{ qualityScore: 1, suggestedChanges: 'diff --git a/x b/x' }],
  };
  const deps = {
    applySuggestedChanges: async () => ({ success: true }),
    runVerification: async () => ({ success: true }),
  };
  const result = await handleNeedsWork({ taskId: 'T5', claim, node: NODE, env: {}, deps });
  assert.equal(result.action, 'merge');
});
