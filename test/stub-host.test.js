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

test('output buffer clear() empties every tag and later records are the only entries', () => {
  const buf = createOutputBuffer();
  buf.record('worker', 'w1');
  buf.record('reviewer', 'r1');
  buf.clear();
  assert.deepEqual(buf.entries(), []);
  assert.deepEqual(buf.byTag('worker'), []);
  buf.record('worker', 'w2');
  assert.deepEqual(buf.entries(), [{ tag: 'worker', entry: 'w2' }]);
});

test('output buffer entries() returns a copy, not the internal array', () => {
  const buf = createOutputBuffer();
  buf.record('worker', 'w1');
  buf.entries().push({ tag: 'worker', entry: 'injected' });
  assert.equal(buf.entries().length, 1);
  assert.deepEqual(buf.byTag('worker'), ['w1']);
});

test('output buffer byTag() returns only that tag and [] when none were recorded', () => {
  const buf = createOutputBuffer();
  buf.record('worker', 'w1');
  assert.deepEqual(buf.byTag('reviewer'), []);
  assert.deepEqual(buf.byTag('worker'), ['w1']);
});

test('each stubHost() gets its own output buffer', () => {
  const a = stubHost();
  const b = stubHost();
  a.output.record('worker', 'only in a');
  assert.equal(a.output.entries().length, 1);
  assert.deepEqual(b.output.entries(), []);
});
