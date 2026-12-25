'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyGitError } = require('../src/git-error-classifier');

test('DNS failure maps to network-dns', () => {
  const r = classifyGitError('fatal: unable to access: Could not resolve host: github.com', 128);
  assert.equal(r.kind, 'network-dns');
});

test('timed out connection maps to network-unreachable', () => {
  const r = classifyGitError('fatal: unable to access: Connection timed out', 128);
  assert.equal(r.kind, 'network-unreachable');
});

test('authentication failure maps to auth', () => {
  const r = classifyGitError('remote: Authentication failed for https://example.invalid/x.git', 128);
  assert.equal(r.kind, 'auth');
});

test('missing repository maps to not-found', () => {
  const r = classifyGitError('ERROR: Repository not found.', 128);
  assert.equal(r.kind, 'not-found');
});

test('exit 0 is not classified as a failure', () => {
  assert.equal(classifyGitError('', 0).kind, 'other');
});
