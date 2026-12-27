'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { failureSignature, routeVerdict } = require('./verification-failure-signature.js');

test('failureSignature normalizes verdicts to stable keys', () => {
  const a = failureSignature('the tests covering it FAIL: foo 123');
  const b = failureSignature('the tests covering it FAIL: foo 456');
  assert.equal(a, b);
});

test('failureSignature lowercases and strips hex', () => {
  const a = failureSignature('error at abcdef1234567890');
  const b = failureSignature('ERROR at ABCDEF1234567890');
  assert.equal(a, b);
});

test('routeVerdict returns needs-fix on repeated signature', () => {
  const { failureSignature } = require('./verification-failure-signature.js');
  const sig = failureSignature('the tests FAIL: foo');
  const r = routeVerdict('the tests FAIL: foo', sig);
  assert.equal(r.state, 'needs-fix');
  assert.match(r.cause, /repeated-failure/);
  assert.equal(r.signature, sig);
});

test('routeVerdict returns blocked on fresh signature', () => {
  const r = routeVerdict('new failure', 'old signature');
  assert.equal(r.state, 'blocked');
  assert.equal(r.cause, null);
});

test('routeVerdict returns blocked when no previous signature', () => {
  const r = routeVerdict('first failure', null);
  assert.equal(r.state, 'blocked');
  assert.equal(r.cause, null);
});
