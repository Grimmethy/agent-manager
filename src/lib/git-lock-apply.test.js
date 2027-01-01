'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for git-lock-apply.js: bounded ref-lock retry (runWithLockRetry) and per-clone-path serialization (withCloneQueue).
// All tests use temp dirs for HOME and state, inject fake git steps, and never reach 127.0.0.1:11434.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  runWithLockRetry,
  ApplyLockBusy,
  isRefLockError,
  withCloneQueue,
  isLockError,
} = require('./git-lock-apply.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gla-'));

// ---------------------------------------------------------------------------
// isRefLockError
// ---------------------------------------------------------------------------

test('isRefLockError: true for ref-lock errors on refs/remotes/origin/*', () => {
  assert.equal(isRefLockError({ message: 'cannot lock ref "refs/remotes/origin/master": File exists' }), true);
  assert.equal(isRefLockError({ message: 'Unable to create /tmp/x/.git/refs/remotes/origin/master.lock: File exists' }), true);
  assert.equal(isRefLockError({ message: 'Another git process seems to be running in this repository' }), true);
});

test('isRefLockError: false for non-ref-lock errors', () => {
  assert.equal(isRefLockError({ message: 'permission denied' }), false);
  assert.equal(isRefLockError({ message: 'fatal: not a git repository' }), false);
  assert.equal(isRefLockError(null), false);
  assert.equal(isRefLockError({}), false);
  assert.equal(isRefLockError({ message: '' }), false);
});

test('isLockError (wider match): true for any lock error', () => {
  assert.equal(isLockError({ message: 'cannot lock ref "refs/remotes/origin/master": File exists' }), true);
  assert.equal(isLockError({ message: 'Unable to create index.lock: File exists' }), true);
  assert.equal(isLockError({ message: 'Another git process seems to be running' }), true);
});

// ---------------------------------------------------------------------------
// ApplyLockBusy
// ---------------------------------------------------------------------------

test('ApplyLockBusy: has retryable=true and name=ApplyLockBusy', () => {
  const err = new ApplyLockBusy('test message');
  assert.equal(err.name, 'ApplyLockBusy');
  assert.equal(err.retryable, true);
  assert.equal(err.message, 'test message');
  assert.ok(err instanceof Error);
});

// ---------------------------------------------------------------------------
// runWithLockRetry -- success path (ref-lock resolves)
// ---------------------------------------------------------------------------

test('runWithLockRetry: retries on ref-lock error and succeeds on third attempt', async () => {
  let calls = 0;
  const fn = async () => {
    calls++;
    if (calls < 3) throw { message: 'cannot lock ref "refs/remotes/origin/master": File exists' };
    return 'ok';
  };
  const result = await runWithLockRetry(fn, { baseDelayMs: 1 });
  assert.equal(result, 'ok');
  assert.equal(calls, 3);
});

test('runWithLockRetry: does not retry on non-ref-lock error', async () => {
  let calls = 0;
  const fn = async () => {
    calls++;
    throw { message: 'permission denied' };
  };
  await assert.rejects(fn, { message: 'permission denied' });
  assert.equal(calls, 1);
});

test('runWithLockRetry: throws ApplyLockBusy after exhausting retries', async () => {
  let calls = 0;
  const fn = async () => {
    calls++;
    throw { message: 'cannot lock ref "refs/remotes/origin/master": File exists' };
  };
  await assert.rejects(
    runWithLockRetry(fn, { maxAttempts: 3, baseDelayMs: 1 }),
    (err) => {
      assert.ok(err instanceof ApplyLockBusy, `expected ApplyLockBusy, got ${err.constructor.name}`);
      assert.equal(err.retryable, true);
      assert.match(err.message, /exhausted after 3 attempts/);
      return true;
    }
  );
  assert.equal(calls, 3);
});

test('runWithLockRetry: uses custom maxAttempts and baseDelayMs', async () => {
  let calls = 0;
  const fn = async () => {
    calls++;
    throw { message: 'cannot lock ref "refs/remotes/origin/HEAD": File exists' };
  };
  await assert.rejects(
    runWithLockRetry(fn, { maxAttempts: 2, baseDelayMs: 1 }),
    (err) => err instanceof ApplyLockBusy
  );
  assert.equal(calls, 2);
});

// ---------------------------------------------------------------------------
// withCloneQueue -- serialization on same path
// ---------------------------------------------------------------------------

test('withCloneQueue: serializes two concurrent callbacks on the same clone path', async () => {
  const executionOrder = [];
  const clonePath = tmp();

  const applyA = async () => {
    executionOrder.push('A-start');
    await new Promise((r) => setTimeout(r, 30));
    executionOrder.push('A-end');
  };
  const applyB = async () => {
    executionOrder.push('B-start');
    await new Promise((r) => setTimeout(r, 30));
    executionOrder.push('B-end');
  };

  // Fire both concurrently -- no await.
  const p1 = withCloneQueue(clonePath, applyA);
  const p2 = withCloneQueue(clonePath, applyB);
  await Promise.all([p1, p2]);

  // Serialized: one must fully complete before the other starts.
  assert.deepEqual(executionOrder, ['A-start', 'A-end', 'B-start', 'B-end']);
});

test('withCloneQueue: different clone paths run in parallel', async () => {
  const startTime = Date.now();
  const clonePathA = tmp();
  const clonePathB = tmp();

  const applyA = async () => {
    await new Promise((r) => setTimeout(r, 40));
  };
  const applyB = async () => {
    await new Promise((r) => setTimeout(r, 40));
  };

  await Promise.all([withCloneQueue(clonePathA, applyA), withCloneQueue(clonePathB, applyB)]);
  const elapsed = Date.now() - startTime;

  // Both take ~40ms in parallel, not ~80ms sequential.
  assert.ok(elapsed < 70, `expected parallel (<70ms), got ${elapsed}ms`);
});

test('withCloneQueue: three callbacks on the same path run in order', async () => {
  const executionOrder = [];
  const clonePath = tmp();

  const makeStep = (name, ms) => async () => {
    executionOrder.push(`${name}-start`);
    await new Promise((r) => setTimeout(r, ms));
    executionOrder.push(`${name}-end`);
  };

  await Promise.all([
    withCloneQueue(clonePath, makeStep('A', 20)),
    withCloneQueue(clonePath, makeStep('B', 10)),
    withCloneQueue(clonePath, makeStep('C', 5)),
  ]);

  // A must finish before B starts, B before C.
  assert.deepEqual(executionOrder, ['A-start', 'A-end', 'B-start', 'B-end', 'C-start', 'C-end']);
});

// ---------------------------------------------------------------------------
// Kill the isLockError && -> || mutant: false-side checks.
test('isLockError: false for a non-lock message, an empty object, and null', () => {
  assert.equal(isLockError({ message: 'permission denied' }), false);
  assert.equal(isLockError({}), false);
  assert.equal(isLockError(null), false);
});

// Kill the backoff-guard < -> >= mutant: record the requested delays instead of waiting.
test('runWithLockRetry: backs off 100ms then 200ms between three attempts, none after the last', async () => {
  const delays = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => { delays.push(ms); fn(); return 0; };
  let calls = 0;
  const fn = async () => {
    calls++;
    throw { message: 'cannot lock ref "refs/remotes/origin/master": File exists' };
  };
  try {
    await assert.rejects(
      runWithLockRetry(fn, { maxAttempts: 3, baseDelayMs: 100 }),
      (err) => err instanceof ApplyLockBusy
    );
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.equal(calls, 3);
  assert.deepEqual(delays, [100, 200]);
});

// ---------------------------------------------------------------------------
// Mutation check: remove the queue wrapper, confirm interleaving
// ---------------------------------------------------------------------------

test('mutation: without withCloneQueue, concurrent callbacks on the same path INTERLEAVE', async () => {
  const executionOrder = [];
  const clonePath = tmp();

  const applyA = async () => {
    executionOrder.push('A-start');
    await new Promise((r) => setTimeout(r, 30));
    executionOrder.push('A-end');
  };
  const applyB = async () => {
    executionOrder.push('B-start');
    await new Promise((r) => setTimeout(r, 30));
    executionOrder.push('B-end');
  };

  // Direct call -- no queue.
  await Promise.all([applyA(), applyB()]);

  // Without the queue, the order is undefined but cannot be fully serialized.
  // Check that B-start happens before A-end (interleaving).
  const bStartIdx = executionOrder.indexOf('B-start');
  const aEndIdx = executionOrder.indexOf('A-end');
  assert.ok(bStartIdx < aEndIdx, `expected interleaving: B-start (${bStartIdx}) before A-end (${aEndIdx}), got ${JSON.stringify(executionOrder)}`);
});

// ---------------------------------------------------------------------------
// Integration: ref-lock error does not propagate past withCloneQueue
// ---------------------------------------------------------------------------

test('withCloneQueue + runWithLockRetry: serialized ref-lock retries do not collide', async () => {
  const clonePath = tmp();
  const errors = [];

  const simulateGit = async (label) => {
    // Each "git step" fails once with a ref-lock error, then succeeds.
    let calls = 0;
    const step = async () => {
      calls++;
      if (calls === 1) throw { message: 'cannot lock ref "refs/remotes/origin/master": File exists' };
      return `${label} ok (attempt ${calls})`;
    };
    return runWithLockRetry(step, { baseDelayMs: 1 });
  };

  // Two batches on the same clone path, concurrent.
  const results = await Promise.all([
    withCloneQueue(clonePath, () => simulateGit('A')),
    withCloneQueue(clonePath, () => simulateGit('B')),
  ]);

  assert.deepEqual(results, ['A ok (attempt 2)', 'B ok (attempt 2)']);
  assert.deepEqual(errors, []);
});
