'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyExecutedVerificationFailure } = require('./verification-gate-route.js');

test('classifyExecutedVerificationFailure identifies test failures', () => {
  const ev = { tests: { passed: false, failures: [{ name: 'test foo', message: 'expected true got false' }] } };
  const result = classifyExecutedVerificationFailure(ev);
  assert.equal(result, 'test-failure');
});
