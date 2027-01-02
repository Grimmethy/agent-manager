'use strict';

// Tests for src/retry-backoff.js. Runs under node:test (`node --test`).
// sleep and random are injected, so no real timers run.

const test = require('node:test');
const assert = require('node:assert/strict');
const { retryWithBackoff } = require('./retry-backoff.js');

function recorder() {
  const sleeps = [];
  const sleep = async (ms) => {
    sleeps.push(ms);
  };
  return { sleeps, sleep };
}

function transientError(message = 'connection refused') {
  const err = new Error(message);
  err.code = 'ECONNREFUSED';
  return err;
}

test('first-try success returns the value with zero sleeps', async () => {
  const { sleeps, sleep } = recorder();
  let calls = 0;
  const result = await retryWithBackoff(async () => {
    calls += 1;
    return 'ok';
  }, { initialDelay: 100, maxRetries: 3, sleep, random: () => 1 });
  assert.equal(result, 'ok');
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test('transient error then success retries once with one sleep', async () => {
  const { sleeps, sleep } = recorder();
  let calls = 0;
  const result = await retryWithBackoff(async () => {
    calls += 1;
    if (calls === 1) throw transientError();
    return 'recovered';
  }, { initialDelay: 100, maxRetries: 3, sleep, random: () => 1 });
  assert.equal(result, 'recovered');
  assert.equal(calls, 2);
  assert.equal(sleeps.length, 1);
});

test('non-transient error rethrows at once with zero sleeps', async () => {
  const { sleeps, sleep } = recorder();
  const original = new Error('bad request');
  original.status = 400;
  let calls = 0;
  await assert.rejects(
    retryWithBackoff(async () => {
      calls += 1;
      throw original;
    }, { initialDelay: 100, maxRetries: 3, sleep, random: () => 1 }),
    (err) => err === original
  );
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test('exhaustion rethrows the last error after maxRetries sleeps', async () => {
  const { sleeps, sleep } = recorder();
  const errors = [];
  let calls = 0;
  await assert.rejects(
    retryWithBackoff(async () => {
      calls += 1;
      const err = transientError(`attempt ${calls}`);
      errors.push(err);
      throw err;
    }, { initialDelay: 100, maxRetries: 2, sleep, random: () => 1 }),
    (err) => err === errors[errors.length - 1]
  );
  assert.equal(calls, 3);
  assert.equal(sleeps.length, 2);
});

test('delay sequence with random=1 equals initialDelay * 2^i', async () => {
  const { sleeps, sleep } = recorder();
  await assert.rejects(
    retryWithBackoff(async () => {
      throw transientError();
    }, { initialDelay: 100, maxRetries: 3, sleep, random: () => 1 })
  );
  assert.deepEqual(sleeps, [100, 200, 400]);
});

test('random scales each delay', async () => {
  const { sleeps, sleep } = recorder();
  await assert.rejects(
    retryWithBackoff(async () => {
      throw transientError();
    }, { initialDelay: 100, maxRetries: 2, sleep, random: () => 0.5 })
  );
  assert.deepEqual(sleeps, [50, 100]);
});

test('default isTransient retries ECONNREFUSED, 503 and timeouts', async () => {
  const transientCases = [
    transientError(),
    Object.assign(new Error('unavailable'), { status: 503 }),
    Object.assign(new Error('unavailable'), { statusCode: 503 }),
    Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
  ];
  for (const failure of transientCases) {
    const { sleeps, sleep } = recorder();
    let calls = 0;
    const result = await retryWithBackoff(async () => {
      calls += 1;
      if (calls === 1) throw failure;
      return 'ok';
    }, { initialDelay: 10, maxRetries: 2, sleep, random: () => 1 });
    assert.equal(result, 'ok');
    assert.equal(calls, 2);
    assert.equal(sleeps.length, 1);
  }
});

test('default isTransient rethrows 4xx and malformed output with no sleep', async () => {
  const nonTransientCases = [
    Object.assign(new Error('bad request'), { status: 400 }),
    Object.assign(new Error('not found'), { statusCode: 404 }),
    new SyntaxError('Unexpected token in malformed output'),
  ];
  for (const failure of nonTransientCases) {
    const { sleeps, sleep } = recorder();
    let calls = 0;
    await assert.rejects(
      retryWithBackoff(async () => {
        calls += 1;
        throw failure;
      }, { initialDelay: 10, maxRetries: 3, sleep, random: () => 1 }),
      (err) => err === failure
    );
    assert.equal(calls, 1);
    assert.deepEqual(sleeps, []);
  }
});

test('invalid options throw TypeError before fn is called', async () => {
  const invalid = [
    undefined,
    null,
    {},
    { initialDelay: -1, maxRetries: 1 },
    { initialDelay: NaN, maxRetries: 1 },
    { initialDelay: '100', maxRetries: 1 },
    { initialDelay: 100, maxRetries: -1 },
    { initialDelay: 100, maxRetries: 1.5 },
    { initialDelay: 100, maxRetries: '2' },
  ];
  for (const opts of invalid) {
    let calls = 0;
    await assert.rejects(
      retryWithBackoff(async () => {
        calls += 1;
        return 'ok';
      }, opts),
      TypeError
    );
    assert.equal(calls, 0);
  }
});
