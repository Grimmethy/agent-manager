'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PATH_RE, feedbackFilePaths, resolveCitedFile } = require('./decompose-premise-check.js');

// All captures PATH_RE makes in a text, mirroring how detectStaleDecomposePremise drives it.
function capture(text) {
  const re = new RegExp(PATH_RE.source, 'g');
  const out = [];
  let m;
  while ((m = re.exec(text))) out.push(m[1]);
  return out;
}

test('PATH_RE captures a leading ../ citation in full', () => {
  assert.deepEqual(capture('see `../src/x.js` for the gate'), ['../src/x.js']);
});

test('PATH_RE does not capture a path whose root is only a suffix (mysrc/x.js)', () => {
  assert.deepEqual(capture('edit mysrc/x.js now'), []);
});

test('PATH_RE still captures a plain backticked src/x.js unchanged', () => {
  assert.deepEqual(capture('see `src/x.js` line 10'), ['src/x.js']);
});

test('feedbackFilePaths returns a ../ path from a requeue note in full', () => {
  assert.deepEqual(feedbackFilePaths(['the real code is at ../src/x.js now']), ['../src/x.js']);
});

test('resolveCitedFile resolves a ../src/x.js citation to the repo file src/x.js', () => {
  const res = resolveCitedFile('/repo', '../src/x.js', { findFn: () => ['/repo/src/x.js'] });
  assert.deepEqual(res, { status: 'unique', relPath: 'src/x.js' });
});

test('PATH_RE captures a multi-level ../../ citation in full', () => {
  assert.deepEqual(capture('see `../../src/x.js` now'), ['../../src/x.js']);
});

test('PATH_RE captures a ./ citation in full', () => {
  assert.deepEqual(capture('see ./src/x.js for the gate'), ['./src/x.js']);
});

test('PATH_RE stops before a trailing :N line ref on a ../ citation', () => {
  assert.deepEqual(feedbackFilePaths(['fix ../src/x.js:42 first']), ['../src/x.js']);
});

test('resolveCitedFile resolves a ../../src/x.js citation to the repo file src/x.js', () => {
  const res = resolveCitedFile('/repo', '../../src/x.js', { findFn: () => ['/repo/src/x.js'] });
  assert.deepEqual(res, { status: 'unique', relPath: 'src/x.js' });
});
