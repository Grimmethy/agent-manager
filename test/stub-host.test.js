'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stubHost, createOutputBuffer } = require('./helpers/stub-host.js');

const CAPABILITIES = [
  ['callModel', 'model call'],
  ['queueWrite', 'queue write'],
  ['fileApply', 'file-apply'],
];

for (const [key, name] of CAPABILITIES) {
  test(`un-overridden ${key} throws 'unexpected call: ${name}'`, () => {
    const host = stubHost();
    assert.throws(() => host[key]('x'), (err) => {
      assert.ok(err.message.includes(`unexpected call: ${name}`), err.message);
      return true;
    });
  });
}

test('an overridden capability runs and the others still throw', () => {
  const calls = [];
  const host = stubHost({
    callModel: (prompt) => {
      calls.push(prompt);
      return { response: 'ok', degenerate: false };
    },
  });
  assert.deepEqual(host.callModel('hello'), { response: 'ok', degenerate: false });
  assert.deepEqual(calls, ['hello']);
  assert.throws(() => host.queueWrite({}), /unexpected call: queue write/);
  assert.throws(() => host.fileApply({}), /unexpected call: file-apply/);
});

test('output buffer returns worker and reviewer entries and writes nothing to stdout', () => {
  const realWrite = process.stdout.write;
  const captured = [];
  process.stdout.write = (chunk, ...rest) => {
    captured.push(String(chunk));
    return true;
  };
  let host;
  try {
    host = stubHost();
    host.output.record('worker', 'draft line');
    host.output.record('reviewer', 'verdict: ok');
    host.output.record('worker', 'second draft line');
  } finally {
    process.stdout.write = realWrite;
  }
  assert.deepEqual(captured, []);
  assert.deepEqual(host.output.byTag('worker'), ['draft line', 'second draft line']);
  assert.deepEqual(host.output.byTag('reviewer'), ['verdict: ok']);
  assert.equal(host.output.entries().length, 3);
});

test('output buffer rejects an unknown tag', () => {
  const buf = createOutputBuffer();
  assert.throws(() => buf.record('planner', 'x'), /unknown tag 'planner'/);
});
