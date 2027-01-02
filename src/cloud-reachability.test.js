'use strict';

// No network: connect is injected, so no socket opens.

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkGateway } = require('./cloud-reachability.js');

// A connect stub that resolves the given outcome and records each call it receives.
function stubConnect(outcome, calls = []) {
  return async (args) => {
    calls.push(args);
    return outcome;
  };
}

test('a refused connection to 127.0.0.1:7450 is reported unreachable with reason refused', async () => {
  const calls = [];
  const result = await checkGateway({ ollamaUrl: 'http://127.0.0.1:7450', connect: stubConnect('refused', calls) });
  assert.deepEqual(result, { reachable: false, host: '127.0.0.1', port: 7450, reason: 'refused' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { host: '127.0.0.1', port: 7450, timeoutMs: 1000 });
});

test('a successful connection is reported reachable', async () => {
  const result = await checkGateway({ ollamaUrl: 'http://127.0.0.1:7450', connect: stubConnect('open') });
  assert.deepEqual(result, { reachable: true });
});

test('a connection that never answers is reported as timeout', async () => {
  const result = await checkGateway({ ollamaUrl: 'http://127.0.0.1:7450', connect: stubConnect('timeout'), timeoutMs: 50 });
  assert.deepEqual(result, { reachable: false, host: '127.0.0.1', port: 7450, reason: 'timeout' });
});

test('a malformed URL resolves as error without throwing and without connecting', async () => {
  const calls = [];
  const result = await checkGateway({ ollamaUrl: 'not a url', connect: stubConnect('open', calls) });
  assert.equal(result.reachable, false);
  assert.equal(result.reason, 'error');
  assert.equal(calls.length, 0);
});

test('a connect that throws resolves as error without rejecting', async () => {
  const throwing = async () => { throw new Error('boom'); };
  const result = await checkGateway({ ollamaUrl: 'http://127.0.0.1:7450', connect: throwing });
  assert.deepEqual(result, { reachable: false, host: '127.0.0.1', port: 7450, reason: 'error' });
});
