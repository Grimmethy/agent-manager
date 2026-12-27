'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runSource } = require('../../src/search/prior-art-core');

function fakeSleep() {
  const calls = [];
  const sleep = async (ms) => {
    calls.push(ms);
  };
  return { calls, sleep };
}

// outcomes: array of { rows } or { error }; each adapter call consumes one entry.
function fakeAdapter(outcomes) {
  const state = { calls: 0 };
  return {
    state,
    async search() {
      const o = outcomes[state.calls];
      state.calls += 1;
      if (o === undefined) throw new Error('adapter called more times than scripted');
      if (o.error) throw o.error;
      return o.rows;
    },
  };
}

function rateLimit() {
  const err = new Error('rate limited');
  err.status = 429;
  return err;
}

function networkError() {
  const err = new Error('connection reset');
  err.code = 'ECONNRESET';
  return err;
}

function badRequest() {
  const err = new Error('bad request');
  err.status = 400;
  return err;
}

test('first-try success returns done with rows and never backs off', async () => {
  const { calls, sleep } = fakeSleep();
  const adapter = fakeAdapter([{ rows: [{ id: 1 }] }]);
  const result = await runSource(adapter, 'q', { minGapMs: 0, backoffMs: 10, sleep });
  assert.deepEqual(result, { status: 'done', rows: [{ id: 1 }] });
  assert.equal(adapter.state.calls, 1);
  assert.deepEqual(calls, []);
});

test('two rate-limit errors then success returns done and records two backoff sleeps', async () => {
  const { calls, sleep } = fakeSleep();
  const adapter = fakeAdapter([
    { error: rateLimit() },
    { error: rateLimit() },
    { rows: [{ id: 2 }] },
  ]);
  const result = await runSource(adapter, 'q', { minGapMs: 0, backoffMs: 10, sleep });
  assert.deepEqual(result, { status: 'done', rows: [{ id: 2 }] });
  assert.equal(adapter.state.calls, 3);
  assert.deepEqual(calls, [10, 20]);
});

test('exhaustion on rate-limit returns failed with empty rows', async () => {
  const { calls, sleep } = fakeSleep();
  const adapter = fakeAdapter([
    { error: rateLimit() },
    { error: rateLimit() },
    { error: rateLimit() },
  ]);
  const result = await runSource(adapter, 'q', { minGapMs: 0, maxAttempts: 3, backoffMs: 10, sleep });
  assert.deepEqual(result, { status: 'failed', rows: [] });
  assert.equal(adapter.state.calls, 3);
  assert.deepEqual(calls, [10, 20]);
});

test('non-retryable error fails immediately with one call and no backoff', async () => {
  const { calls, sleep } = fakeSleep();
  const adapter = fakeAdapter([{ error: badRequest() }, { rows: [{ id: 9 }] }]);
  const result = await runSource(adapter, 'q', { minGapMs: 0, maxAttempts: 3, backoffMs: 10, sleep });
  assert.deepEqual(result, { status: 'failed', rows: [] });
  assert.equal(adapter.state.calls, 1);
  assert.deepEqual(calls, []);
});
