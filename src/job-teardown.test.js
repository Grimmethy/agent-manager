'use strict';
// Run: node --test src/job-teardown.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');

const { runJob, makeJobTempDir } = require('./job-teardown.js');

test('releases run in reverse registration order on success', async () => {
  const order = [];
  const result = await runJob('ok', async (ctx) => {
    ctx.onRelease(() => order.push('a'));
    ctx.onRelease(() => order.push('b'));
    ctx.onRelease(() => order.push('c'));
    return 42;
  });
  assert.equal(result, 42);
  assert.deepEqual(order, ['c', 'b', 'a']);
});

test('releases run when fn throws, and the original error is rethrown', async () => {
  const order = [];
  const boom = new Error('boom');
  await assert.rejects(
    runJob('throws', async (ctx) => {
      ctx.onRelease(() => order.push('first'));
      ctx.onRelease(() => order.push('second'));
      throw boom;
    }),
    (err) => err === boom,
  );
  assert.deepEqual(order, ['second', 'first']);
});

test('a throwing release does not stop the other releases', async () => {
  const order = [];
  const origWrite = process.stderr.write;
  let stderrOut = '';
  process.stderr.write = (chunk) => { stderrOut += String(chunk); return true; };
  try {
    await runJob('relfail', async (ctx) => {
      ctx.onRelease(() => order.push('a'));
      ctx.onRelease(() => { throw new Error('release-boom'); });
      ctx.onRelease(() => order.push('c'));
    });
  } finally {
    process.stderr.write = origWrite;
  }
  assert.deepEqual(order, ['c', 'a']);
  assert.match(stderrOut, /runJob:relfail/);
  assert.match(stderrOut, /release-boom/);
});

test('makeJobTempDir returns an existing directory and cleanup removes it', () => {
  const tmp = makeJobTempDir('job-teardown-test-');
  assert.equal(fs.statSync(tmp.path).isDirectory(), true);
  tmp.cleanup();
  assert.equal(fs.existsSync(tmp.path), false);
});
