'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { createRunNowHandler } = require('./run-now.js');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('two rapid clicks produce exactly one start call', async () => {
  let calls = 0;
  const d = deferred();
  const handler = createRunNowHandler({
    start: () => {
      calls += 1;
      return d.promise;
    },
  });

  const first = handler();
  const second = handler();
  const secondResult = await second;
  assert.equal(calls, 1);
  assert.equal(secondResult.started, false);

  d.resolve({ runId: 'r1' });
  const firstResult = await first;
  assert.equal(firstResult.started, true);
  assert.equal(calls, 1);
});

test('a click after settlement calls start again', async () => {
  let calls = 0;
  const handler = createRunNowHandler({
    start: async () => {
      calls += 1;
      return { runId: `r${calls}` };
    },
  });

  await handler();
  assert.equal(calls, 1);
  const again = await handler();
  assert.equal(calls, 2);
  assert.equal(again.started, true);
});

test('a rejected start clears the flag and reaches the caller', async () => {
  let calls = 0;
  const handler = createRunNowHandler({
    start: async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error('boom');
      }
      return { runId: 'ok' };
    },
  });

  await assert.rejects(handler(), /boom/);
  const retry = await handler();
  assert.equal(calls, 2);
  assert.equal(retry.started, true);
});
