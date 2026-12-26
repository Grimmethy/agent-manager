const test = require('node:test');
const assert = require('node:assert/strict');
const { isInfraErrorBlockerType, parseInfraErrorBlockerTypes } = require('./infra-error-requeue.js');

test('listed value is accepted', () => {
  assert.equal(isInfraErrorBlockerType('alpha', ['alpha', 'beta']), true);
});

test('case and whitespace variant is accepted', () => {
  assert.equal(isInfraErrorBlockerType('  ALPHA ', ['alpha']), true);
  assert.equal(isInfraErrorBlockerType('alpha', [' Alpha ']), true);
});

test('unlisted value is rejected', () => {
  assert.equal(isInfraErrorBlockerType('gamma', ['alpha', 'beta']), false);
});

test('empty accepted list rejects every type', () => {
  assert.equal(isInfraErrorBlockerType('alpha', []), false);
});

test('non-string blocker type and non-array accepted list return false', () => {
  assert.equal(isInfraErrorBlockerType(null, ['alpha']), false);
  assert.equal(isInfraErrorBlockerType(42, ['alpha']), false);
  assert.equal(isInfraErrorBlockerType('alpha', 'alpha'), false);
  assert.equal(isInfraErrorBlockerType('', ['']), false);
});

test('parse trims, lowercases and drops empty entries', () => {
  assert.deepEqual(parseInfraErrorBlockerTypes(' Alpha , ,beta,, '), ['alpha', 'beta']);
});

test('parse of a non-string yields an empty list', () => {
  assert.deepEqual(parseInfraErrorBlockerTypes(undefined), []);
  assert.deepEqual(parseInfraErrorBlockerTypes(null), []);
  assert.deepEqual(parseInfraErrorBlockerTypes(['alpha']), []);
});

test('env-style string with empty entries parses to the non-empty ones', () => {
  const accepted = parseInfraErrorBlockerTypes(',,alpha,,');
  assert.deepEqual(accepted, ['alpha']);
  assert.equal(isInfraErrorBlockerType('alpha', accepted), true);
  assert.equal(isInfraErrorBlockerType('', accepted), false);
});
