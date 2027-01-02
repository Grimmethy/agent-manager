'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveRecordKey } = require('./record-key');

// Counting derive function so each test can assert whether it was called.
function makeDerive(value = 'derived-key') {
  const derive = (record) => {
    derive.calls += 1;
    return value;
  };
  derive.calls = 0;
  return derive;
}

test('a persisted taskId beats a derived key and derive is not called', () => {
  const derive = makeDerive();
  const key = resolveRecordKey({ taskId: 'task-1', legacy: true }, derive);
  assert.equal(key, 'task-1');
  assert.equal(derive.calls, 0);
});

test('a persisted runId is used when there is no taskId and derive is not called', () => {
  const derive = makeDerive();
  const key = resolveRecordKey({ runId: 'run-9', legacy: true }, derive);
  assert.equal(key, 'run-9');
  assert.equal(derive.calls, 0);
});

test('a legacy record with no persisted id gets the derived key', () => {
  const derive = makeDerive('derived-key');
  const record = { legacy: true };
  const key = resolveRecordKey(record, derive);
  assert.equal(key, 'derived-key');
  assert.equal(derive.calls, 1);
});

test('a non-legacy record with no persisted id gets null and derive is not called', () => {
  const derive = makeDerive();
  assert.equal(resolveRecordKey({ legacy: false }, derive), null);
  assert.equal(resolveRecordKey({}, derive), null);
  assert.equal(derive.calls, 0);
});

test('non-string taskId on a non-legacy record resolves to null', () => {
  const derive = makeDerive();
  assert.equal(resolveRecordKey({ taskId: 42 }, derive), null);
  assert.equal(derive.calls, 0);
});

test('empty, whitespace, and non-string record input resolves to null and never the derived key', () => {
  const derive = makeDerive();
  const inputs = [null, undefined, 42, '', '   ', true, ['x']];
  for (const input of inputs) {
    assert.equal(resolveRecordKey(input, derive), null, `input ${JSON.stringify(input)}`);
  }
  assert.equal(derive.calls, 0);
});
