'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mapAttemptStopReason } = require('../src/attempt-stop-reason');

test('stop maps to done-reason-stop', () => {
  assert.equal(mapAttemptStopReason({ doneReason: 'stop' }), 'done-reason-stop');
});

test('null, undefined and empty doneReason map to no-done-reason', () => {
  assert.equal(mapAttemptStopReason({ doneReason: null }), 'no-done-reason');
  assert.equal(mapAttemptStopReason({ doneReason: undefined }), 'no-done-reason');
  assert.equal(mapAttemptStopReason({ doneReason: '' }), 'no-done-reason');
});

test('length without a cut-off tool-call payload maps to length', () => {
  assert.equal(mapAttemptStopReason({ doneReason: 'length', content: 'plain prose' }), 'length');
  assert.equal(mapAttemptStopReason({ doneReason: 'length' }), 'length');
});

test('length with a cut-off tool-call payload maps to tool-loop-exhausted', () => {
  assert.equal(
    mapAttemptStopReason({ doneReason: 'length', content: 'x <tool_call>{"name":"edit_file"' }),
    'tool-loop-exhausted',
  );
});

test('an unrecognised value maps to unmapped-<raw value>', () => {
  assert.equal(mapAttemptStopReason({ doneReason: 'weird' }), 'unmapped-weird');
});

test('a non-string raw value is stringified into the unmapped- form', () => {
  assert.equal(mapAttemptStopReason({ doneReason: 42 }), 'unmapped-42');
});

test("'other' is never returned", () => {
  const inputs = [
    { doneReason: 'stop' }, { doneReason: null }, { doneReason: '' },
    { doneReason: 'length' }, { doneReason: 'weird' }, { doneReason: 42 },
    { doneReason: { x: 1 } }, {},
  ];
  for (const input of inputs) {
    assert.notEqual(mapAttemptStopReason(input), 'other');
  }
});
