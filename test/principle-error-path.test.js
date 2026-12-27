'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findErrorPaths, checkAcceptanceLineClaims } = require('../src/principle-error-path.js');

function diffOf(lines) {
  return lines.join('\n');
}

test('catch with only a console.* call has hasResponse false, even when the log text says return', () => {
  const diff = diffOf([
    'diff --git a/src/x.js b/src/x.js',
    '--- a/src/x.js',
    '+++ b/src/x.js',
    '@@ -1,2 +1,5 @@',
    ' function f() {',
    '+  try { go(); } catch (e) {',
    "+    console.error('could not return value');",
    '+  }',
    ' }',
  ]);
  const records = findErrorPaths(diff);
  assert.equal(records.length, 1);
  assert.equal(records[0].file, 'src/x.js');
  assert.equal(records[0].line, 2);
  assert.equal(records[0].hasResponse, false);
});

test('same catch with a non-log response in its hunk has hasResponse true', () => {
  const diff = diffOf([
    'diff --git a/src/x.js b/src/x.js',
    '--- a/src/x.js',
    '+++ b/src/x.js',
    '@@ -1,2 +1,5 @@',
    ' function f() {',
    '+  try { go(); } catch (e) {',
    "+    console.error('failed');",
    '+    return null;',
    '+  }',
    ' }',
  ]);
  const records = findErrorPaths(diff);
  assert.equal(records.length, 1);
  assert.equal(records[0].hasResponse, true);
});

test('an added if (err) branch becomes one record with file, line, hasResponse and hasRoute', () => {
  const diff = diffOf([
    'diff --git a/src/y.js b/src/y.js',
    '--- a/src/y.js',
    '+++ b/src/y.js',
    '@@ -1,1 +1,4 @@',
    ' const x = 1;',
    '+if (err) {',
    '+  logger.warn(err);',
    '+  res.status(500).send();',
    '+}',
  ]);
  const records = findErrorPaths(diff);
  assert.equal(records.length, 1);
  assert.deepEqual(Object.keys(records[0]).sort(), ['file', 'hasResponse', 'hasRoute', 'line']);
  assert.equal(records[0].file, 'src/y.js');
  assert.equal(records[0].line, 2);
  assert.equal(records[0].hasResponse, true);
  assert.equal(records[0].hasRoute, false);
});

test('an added if (error) branch with only a logger call has hasResponse false', () => {
  const diff = diffOf([
    'diff --git a/src/y.js b/src/y.js',
    '--- a/src/y.js',
    '+++ b/src/y.js',
    '@@ -1,1 +1,3 @@',
    ' const x = 1;',
    '+if (error) {',
    '+  logger.warn(error);',
    '+}',
  ]);
  const records = findErrorPaths(diff);
  assert.equal(records.length, 1);
  assert.equal(records[0].hasResponse, false);
});

test('a route registration in the same hunk sets hasRoute', () => {
  const diff = diffOf([
    'diff --git a/src/r.js b/src/r.js',
    '--- a/src/r.js',
    '+++ b/src/r.js',
    '@@ -1,1 +1,4 @@',
    ' const x = 1;',
    "+app.get('/x', handler);",
    '+try { go(); } catch (e) {',
    '+}',
  ]);
  const records = findErrorPaths(diff);
  assert.equal(records.length, 1);
  assert.equal(records[0].hasRoute, true);
});

test('checkAcceptanceLineClaims lists an outside claim with ranges and a no-file claim in skipped', () => {
  const diff = diffOf([
    'diff --git a/src/x.js b/src/x.js',
    '--- a/src/x.js',
    '+++ b/src/x.js',
    '@@ -1,2 +1,3 @@',
    ' a',
    '+b',
    ' c',
  ]);
  const acceptance = [
    'src/x.js:2 is inside the change',
    'src/x.js:50 is outside the change',
    'Check line 7 of the handler',
  ].join('\n');
  const result = checkAcceptanceLineClaims(acceptance, diff);
  assert.deepEqual(result.ranges, { 'src/x.js': [{ start: 1, end: 3 }] });
  assert.equal(result.outside.length, 1);
  assert.equal(result.outside[0].file, 'src/x.js');
  assert.equal(result.outside[0].line, 50);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].reason, 'no file path');
});
