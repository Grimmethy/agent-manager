'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { writeTaskSerialized } = require('../src/review-task-write-queue.js');

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

async function flushMicrotasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

test('same task id: second write waits for first to settle, completes in order', async () => {
  const events = [];
  const gate = deferred();
  const a = writeTaskSerialized('t1', async () => {
    events.push('A-start');
    await gate.promise;
    events.push('A-end');
    return 'a';
  });
  const b = writeTaskSerialized('t1', async () => {
    events.push('B-start');
    return 'b';
  });
  await flushMicrotasks();
  assert.deepStrictEqual(events, ['A-start']);
  gate.resolve();
  assert.strictEqual(await a, 'a');
  assert.strictEqual(await b, 'b');
  assert.deepStrictEqual(events, ['A-start', 'A-end', 'B-start']);
});

test('resolves to fn return value; rejection affects only its own call', async () => {
  const failing = writeTaskSerialized('t2', async () => { throw new Error('boom'); });
  const succeeding = writeTaskSerialized('t2', async () => 'ok');
  await assert.rejects(failing, { message: 'boom' });
  assert.strictEqual(await succeeding, 'ok');
});

test('different task ids are not serialized against each other', async () => {
  const gate = deferred();
  const slow = writeTaskSerialized('t4', async () => { await gate.promise; return 'slow'; });
  const fast = await writeTaskSerialized('t3', async () => 'fast');
  assert.strictEqual(fast, 'fast');
  gate.resolve();
  assert.strictEqual(await slow, 'slow');
});

test('full sequence completes with setTimeout and setInterval stubbed to throw', async () => {
  const origTimeout = global.setTimeout;
  const origInterval = global.setInterval;
  const stub = () => { throw new Error('timer used'); };
  global.setTimeout = stub;
  global.setInterval = stub;
  try {
    const out = [];
    out.push(await writeTaskSerialized('t5', async () => 1));
    out.push(await writeTaskSerialized('t5', () => 2));
    out.push(await writeTaskSerialized('t5', async () => { throw new Error('x'); }).catch(() => 3));
    out.push(await writeTaskSerialized('t5', async () => 4));
    assert.deepStrictEqual(out, [1, 2, 3, 4]);
  } finally {
    global.setTimeout = origTimeout;
    global.setInterval = origInterval;
  }
});
