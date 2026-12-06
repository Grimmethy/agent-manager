'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { describeError } = require('../src/error-reason.js');

test('Error with code includes code in brackets', () => {
  const err = new Error('permission denied');
  err.code = 'EACCES';
  const result = describeError(err);
  assert.strictEqual(result, 'permission denied [EACCES]');
  assert.ok(!result.includes('[object Object]'));
});

test('plain string is returned trimmed', () => {
  const result = describeError('  something broke  ');
  assert.strictEqual(result, 'something broke');
  assert.ok(!result.includes('[object Object]'));
});

test('object with error.message extracts inner message', () => {
  const result = describeError({ error: { message: 'inner fail' } });
  assert.strictEqual(result, 'inner fail');
  assert.ok(!result.includes('[object Object]'));
});

test('raw JSON body with reason field extracts reason', () => {
  const result = describeError('{"reason": "bad input"}');
  assert.strictEqual(result, 'bad input');
  assert.ok(!result.includes('[object Object]'));
});

test('circular object returns truncated JSON or unknown error', () => {
  const obj = {};
  obj.self = obj;
  const result = describeError(obj);
  assert.ok(typeof result === 'string');
  assert.ok(result.length > 0);
  assert.ok(!result.includes('[object Object]'));
});

test('undefined returns unknown error', () => {
  const result = describeError(undefined);
  assert.strictEqual(result, 'unknown error');
  assert.ok(!result.includes('[object Object]'));
});
