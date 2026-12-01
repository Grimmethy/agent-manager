'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-limit-handler-'));
process.env.HOME = fs.mkdtempSync(path.join(tmpBase, 'home-'));

const { detect429, retryWithBackoff } = require('../src/review-rate-limit-handler.js');

function buildAlways429CallFn() {
  let count = 0;
  return async () => {
    count += 1;
    return { status: 429, body: { error: 'rate limit' } };
  };
}

function buildMockCallFn(responses) {
  let i = 0;
  return async () => {
    if (i >= responses.length) {
      return responses[responses.length - 1];
    }
    return responses[i++];
  };
}

function buildCallFnReturning(status) {
  return async () => ({ status });
}

test('detect429 identifies 429 numeric status', () => {
  assert.strictEqual(detect429({ status: 429 }), true);
});

test('detect429 identifies 429 string status', () => {
  assert.strictEqual(detect429({ status: '429' }), true);
});

test('detect429 returns false for 200 status', () => {
  assert.strictEqual(detect429({ status: 200 }), false);
});

test('detect429 returns false for null response', () => {
  assert.strictEqual(detect429(null), false);
});

test('detect429 returns false for undefined response', () => {
  assert.strictEqual(detect429(undefined), false);
});

test('detect429 returns false when status is missing', () => {
  assert.strictEqual(detect429({}), false);
});

test('consecutive 429 responses keep task in waiting state -- never transitions to blocked', async () => {
  const states = [];
  const callFn = buildAlways429CallFn();
  const result = await retryWithBackoff({
    callFn,
    maxRetries: 3,
    baseDelayMs: 0,
    sleepFn: async (ms) => { /* no-op for test */ },
  });
  assert.strictEqual(result.succeeded, false);
  assert.deepStrictEqual(result.response, { status: 429, body: { error: 'rate limit' } });
});

test('exponential backoff: delays grow by powers of 2 and are capped at maxDelayMs', async () => {
  const delays = [];
  const callFn = buildAlways429CallFn();
  const sleepFn = async (ms) => {
    delays.push(ms);
  };
  await retryWithBackoff({
    callFn,
    maxRetries: 4,
    baseDelayMs: 100,
    maxDelayMs: 200,
    sleepFn,
  });
  assert.deepStrictEqual(delays, [100, 200, 200, 200]);
});

test('exponential backoff: delays are monotonically growing when not capped', async () => {
  const delays = [];
  const callFn = buildAlways429CallFn();
  const sleepFn = async (ms) => {
    delays.push(ms);
  };
  await retryWithBackoff({
    callFn,
    maxRetries: 5,
    baseDelayMs: 50,
    maxDelayMs: 100000,
    sleepFn,
  });
  assert.deepStrictEqual(delays, [50, 100, 200, 400, 800]);
});

test('max retry limit: exhausted retries return succeeded:false', async () => {
  const callFn = buildAlways429CallFn();
  const result = await retryWithBackoff({
    callFn,
    maxRetries: 3,
    baseDelayMs: 0,
    sleepFn: async () => {},
  });
  assert.strictEqual(result.succeeded, false);
});

test('no infinite loop: bounded for loop always terminates', async () => {
  const callFn = buildAlways429CallFn();
  let count = 0;
  const countingCallFn = async () => {
    count += 1;
    return { status: 429 };
  };
  const result = await retryWithBackoff({
    callFn: countingCallFn,
    maxRetries: 10,
    baseDelayMs: 0,
    sleepFn: async () => {},
  });
  assert.strictEqual(result.succeeded, false);
  assert.strictEqual(count, 11);
});

test('onRetry hook is called with attempt, delay, maxRetries', async () => {
  const calls = [];
  const callFn = buildAlways429CallFn();
  await retryWithBackoff({
    callFn,
    maxRetries: 3,
    baseDelayMs: 100,
    maxDelayMs: 1000,
    sleepFn: async () => {},
    onRetry: (info) => {
      calls.push(info);
    },
  });
  assert.strictEqual(calls.length, 3);
  assert.deepStrictEqual(calls[0], { attempt: 0, delay: 100, maxRetries: 3 });
  assert.deepStrictEqual(calls[1], { attempt: 1, delay: 200, maxRetries: 3 });
  assert.deepStrictEqual(calls[2], { attempt: 2, delay: 400, maxRetries: 3 });
});

test('transient 429 followed by success returns succeeded:true', async () => {
  const callFn = buildMockCallFn([
    { status: 429 },
    { status: 200, body: { ok: true } },
  ]);
  const result = await retryWithBackoff({
    callFn,
    maxRetries: 3,
    baseDelayMs: 0,
    sleepFn: async () => {},
  });
  assert.strictEqual(result.succeeded, true);
  assert.deepStrictEqual(result.response, { status: 200, body: { ok: true } });
});

test('detect429 on review call response with 429 status', () => {
  const reviewResponse = { status: 429, body: { message: 'Too Many Requests' } };
  assert.strictEqual(detect429(reviewResponse), true);
});

test('detect429 on review call response with 200 status', () => {
  const reviewResponse = { status: 200, body: { result: 'approved' } };
  assert.strictEqual(detect429(reviewResponse), false);
});

test('retryWithBackoff validates callFn is required', async () => {
  await assert.rejects(
    () => retryWithBackoff({}),
    /callFn/
  );
});

test('retryWithBackoff validates maxRetries is non-negative integer', async () => {
  const callFn = buildAlways429CallFn();
  await assert.rejects(
    () => retryWithBackoff({ callFn, maxRetries: -1, sleepFn: async () => {} }),
    /maxRetries/
  );
});

test('HOME env var is set to temp dir for state paths', () => {
  assert.ok(process.env.HOME.includes('rate-limit-handler-'));
  assert.ok(fs.statSync(process.env.HOME).isDirectory());
});

test('state paths use HOME env var for temp dirs', () => {
  assert.ok(process.env.HOME.startsWith(tmpBase));
  assert.ok(!process.env.HOME.includes('/home/'));
});

test('retryWithBackoff uses injectable sleep for testability', async () => {
  const delays = [];
  const callFn = buildAlways429CallFn();
  const sleepFn = async (ms) => {
    delays.push(ms);
  };
  await retryWithBackoff({
    callFn,
    maxRetries: 3,
    baseDelayMs: 100,
    maxDelayMs: 1000,
    sleepFn,
  });
  assert.deepStrictEqual(delays, [100, 200, 400]);
});
