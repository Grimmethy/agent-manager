'use strict';
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');

// Stub the capability gate before the handler loads, so the test does not depend on the node registry on disk.
// The handler destructures isReviewCapable at require time, so it keeps this mock; the mock reads `capable` on each call.
const caps = require('../node-capabilities');
let capable = true;
mock.method(caps, 'isReviewCapable', () => capable);
const { handleNeedsWork, MAX_RETRIES } = require('./needs-work-handler');

const NODE = { id: 'test-node' };

// Builds a stub pair that records every call, so tests can assert which stubs ran and with what arguments.
function recordingDeps({ apply = { success: true }, verify = { success: true } } = {}) {
  const calls = { apply: [], verify: [] };
  const deps = {
    applySuggestedChanges: async (branch, changes) => {
      calls.apply.push({ branch, changes });
      return apply;
    },
    runVerification: async (branch, env) => {
      calls.verify.push({ branch, env });
      return verify;
    },
  };
  return { deps, calls };
}

test('an apply failure retries and increments retryCount', async () => {
  const claim = {
    retryCount: 0,
    workingBranch: 'agent/test-branch',
    reviews: [{ qualityScore: 1, suggestedChanges: 'diff --git a/x b/x' }],
  };
  const result = await handleNeedsWork({ taskId: 'T1', claim, node: NODE, env: {} });
  assert.notEqual(result.action, 'merge');
  assert.equal(result.action, 'retry');
  assert.equal(result.reason, 'apply failed');
  assert.equal(result.retryCount, 1);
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

test('retry cap: retryCount at MAX_RETRIES blocks and calls no stubs', async () => {
  const claim = {
    retryCount: MAX_RETRIES,
    workingBranch: 'agent/test-branch',
    reviews: [{ qualityScore: 1, suggestedChanges: 'diff --git a/x b/x' }],
  };
  const { deps, calls } = recordingDeps();
  const result = await handleNeedsWork({ taskId: 'T6', claim, node: NODE, env: {}, deps });
  assert.equal(result.action, 'block');
  assert.equal(result.reason, 'retry cap exceeded');
  assert.equal(result.retryCount, MAX_RETRIES);
  assert.equal(calls.apply.length, 0);
  assert.equal(calls.verify.length, 0);
});

test('retry cap: retryCount one below MAX_RETRIES still merges with passing stubs', async () => {
  const claim = {
    retryCount: MAX_RETRIES - 1,
    workingBranch: 'agent/test-branch',
    reviews: [{ qualityScore: 1, suggestedChanges: 'diff --git a/x b/x' }],
  };
  const { deps } = recordingDeps();
  const result = await handleNeedsWork({ taskId: 'T7', claim, node: NODE, env: {}, deps });
  assert.equal(result.action, 'merge');
});

test('a node that is not review-capable hands off and calls no stubs', async () => {
  const claim = {
    retryCount: 0,
    workingBranch: 'agent/test-branch',
    reviews: [{ qualityScore: 1, suggestedChanges: 'diff --git a/x b/x' }],
  };
  const { deps, calls } = recordingDeps();
  capable = false;
  try {
    const result = await handleNeedsWork({ taskId: 'T8', claim, node: NODE, env: {}, deps });
    assert.equal(result.action, 'handoff');
    assert.equal(result.reason, 'node not review-capable');
  } finally {
    capable = true;
  }
  assert.equal(calls.apply.length, 0);
  assert.equal(calls.verify.length, 0);
});

test('the highest-quality review supplies the applied changes', async () => {
  const claim = {
    retryCount: 0,
    workingBranch: 'agent/test-branch',
    reviews: [
      { qualityScore: 2, suggestedChanges: 'diff --git a/two b/two' },
      { qualityScore: 5, suggestedChanges: 'diff --git a/five b/five' },
      { qualityScore: 1, suggestedChanges: 'diff --git a/one b/one' },
    ],
  };
  const { deps, calls } = recordingDeps();
  const result = await handleNeedsWork({ taskId: 'T9', claim, node: NODE, env: {}, deps });
  assert.equal(result.action, 'merge');
  assert.equal(calls.apply.length, 1);
  assert.equal(calls.apply[0].changes, 'diff --git a/five b/five');
});

test('apply receives the working branch and changes; verify receives the branch and env', async () => {
  const claim = {
    retryCount: 0,
    workingBranch: 'agent/distinct-branch-42',
    reviews: [{ qualityScore: 1, suggestedChanges: 'diff --git a/q b/q' }],
  };
  const env = { MARK: 'x' };
  const { deps, calls } = recordingDeps({ verify: { success: false, reason: 'lint failed' } });
  await handleNeedsWork({ taskId: 'T10', claim, node: NODE, env, deps });
  assert.equal(calls.apply[0].branch, 'agent/distinct-branch-42');
  assert.equal(calls.apply[0].changes, 'diff --git a/q b/q');
  assert.equal(calls.verify[0].branch, 'agent/distinct-branch-42');
  assert.equal(calls.verify[0].env, env);
});

test('a verification failure at the last retry picks the next review feedback with wraparound', async () => {
  const claim = {
    retryCount: MAX_RETRIES - 1,
    workingBranch: 'agent/test-branch',
    reviews: [
      { qualityScore: 1, suggestedChanges: 'diff --git a/a b/a', feedback: 'first' },
      { qualityScore: 2, suggestedChanges: 'diff --git a/b b/b', feedback: 'second' },
      { qualityScore: 3, suggestedChanges: 'diff --git a/c b/c', feedback: 'third' },
    ],
  };
  const { deps } = recordingDeps({ verify: { success: false, reason: 'lint failed' } });
  const result = await handleNeedsWork({ taskId: 'T11', claim, node: NODE, env: {}, deps });
  assert.equal(result.action, 'retry');
  assert.equal(result.retryCount, MAX_RETRIES);
  // (retryCount + 1) % 3 === 0, so the wrapped index selects the first review.
  assert.equal(result.feedback, 'first');
});
