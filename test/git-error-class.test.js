'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyGitError } = require('../src/git-error-class');

test('returns network for Could not resolve host', () => {
  const r = classifyGitError('fatal: unable to access: Could not resolve host: github.com');
  assert.equal(r, 'network');
});

test('returns network for Connection timed out', () => {
  const r = classifyGitError('fatal: unable to access: Connection timed out');
  assert.equal(r, 'network');
});

test('returns network for Connection refused', () => {
  const r = classifyGitError('fatal: unable to access: Connection refused');
  assert.equal(r, 'network');
});

test('returns network for Temporary failure in name resolution', () => {
  const r = classifyGitError('fatal: unable to access: Temporary failure in name resolution');
  assert.equal(r, 'network');
});

test('returns other for non-network error', () => {
  const r = classifyGitError('fatal: not a git repository');
  assert.equal(r, 'other');
});
