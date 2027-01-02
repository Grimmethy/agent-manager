'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findOutOfScopePaths } = require('./diff-scope.js');

test('a deleted file not in the Files list is returned', () => {
  const diff = [
    'diff --git a/src/old-thing.js b/src/old-thing.js',
    'deleted file mode 100644',
    'index 0000000..0000000',
    '--- a/src/old-thing.js',
    '+++ /dev/null',
    '@@ -1,3 +0,0 @@',
    '-old content',
    '',
    'diff --git a/src/main.js b/src/main.js',
    'index abc1234..def5678 100644',
    '--- a/src/main.js',
    '+++ b/src/main.js',
    '@@ -1,3 +1,3 @@',
    ' foo();',
    '+bar();',
    ' baz();',
  ].join('\n');
  const result = findOutOfScopePaths(diff, ['src/main.js']);
  assert.deepEqual(result, ['src/old-thing.js']);
});

test('a diff that edits only listed files returns nothing', () => {
  const diff = [
    'diff --git a/src/a.js b/src/a.js',
    'index abc1234..def5678 100644',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1,3 +1,3 @@',
    '-old',
    '+new',
    ' same',
    '',
    'diff --git a/src/b.js b/src/b.js',
    'index abc1234..def5678 100644',
    '--- a/src/b.js',
    '+++ b/src/b.js',
    '@@ -1,2 +1,2 @@',
    '-x',
    '+y',
  ].join('\n');
  const result = findOutOfScopePaths(diff, ['src/a.js', 'src/b.js']);
  assert.deepEqual(result, []);
});

test('a new file outside the Files list is returned', () => {
  const diff = [
    'diff --git a/src/main.js b/src/main.js',
    'index abc1234..def5678 100644',
    '--- a/src/main.js',
    '+++ b/src/main.js',
    '@@ -1,2 +1,2 @@',
    '-a',
    '+b',
    '',
    'diff --git a/src/new-thing.js b/src/new-thing.js',
    'new file mode 100644',
    'index 0000000..abc1234',
    '--- /dev/null',
    '+++ b/src/new-thing.js',
    '@@ -0,0 +1,3 @@',
    '+line1',
    '+line2',
    '+line3',
  ].join('\n');
  const result = findOutOfScopePaths(diff, ['src/main.js']);
  assert.deepEqual(result, ['src/new-thing.js']);
});

test('a rename outside the Files list returns both the old and the new path', () => {
  const diff = [
    'diff --git a/src/main.js b/src/main.js',
    'index abc1234..def5678 100644',
    '--- a/src/main.js',
    '+++ b/src/main.js',
    '@@ -1,2 +1,2 @@',
    '-a',
    '+b',
    '',
    'diff --git a/old-name.js b/new-name.js',
    'index abc1234..def5678 100644',
    '--- a/old-name.js',
    '+++ b/new-name.js',
    '@@ -1,2 +1,2 @@',
    '-x',
    '+y',
  ].join('\n');
  const result = findOutOfScopePaths(diff, ['src/main.js']);
  assert.deepEqual(result, ['old-name.js', 'new-name.js']);
});

test('empty diff text returns empty array', () => {
  assert.deepEqual(findOutOfScopePaths('', ['a.js']), []);
});

test('duplicate out-of-scope paths are returned once (first-seen order)', () => {
  // A pathological case: same path appearing twice in the diff headers.
  const diff = [
    'diff --git a/extra.js b/extra.js',
    'index abc..def 100644',
    '--- a/extra.js',
    '+++ b/extra.js',
    '@@ -1 +1 @@',
    '-a',
    '+b',
  ].join('\n');
  const result = findOutOfScopePaths(diff, []);
  assert.deepEqual(result, ['extra.js']);
});

test('a CRLF-terminated diff whose paths are all in the Files list returns nothing', () => {
  const diff = [
    'diff --git a/src/a.js b/src/a.js',
    'index abc1234..def5678 100644',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1 +1 @@',
    '-x',
    '+y',
    'diff --git a/src/b.js b/src/b.js',
    'index abc1234..def5678 100644',
    '--- a/src/b.js',
    '+++ b/src/b.js',
    '@@ -1 +1 @@',
    '-x',
    '+y',
  ].join('\r\n');
  assert.deepEqual(findOutOfScopePaths(diff, ['src/a.js', 'src/b.js']), []);
});

test('a CRLF-terminated diff reports an out-of-scope path without the carriage return', () => {
  const diff = [
    'diff --git a/src/a.js b/src/a.js',
    'index abc1234..def5678 100644',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1 +1 @@',
    '-x',
    '+y',
    'diff --git a/src/other.js b/src/other.js',
    'index abc1234..def5678 100644',
    '--- a/src/other.js',
    '+++ b/src/other.js',
    '@@ -1 +1 @@',
    '-x',
    '+y',
  ].join('\r\n');
  assert.deepEqual(findOutOfScopePaths(diff, ['src/a.js']), ['src/other.js']);
});

test('a hunk body line that looks like a diff header is ignored', () => {
  const diff = [
    'diff --git a/src/main.js b/src/main.js',
    'index abc1234..def5678 100644',
    '--- a/src/main.js',
    '+++ b/src/main.js',
    '@@ -1,2 +1,3 @@',
    ' foo();',
    '+diff --git a/src/evil.js b/src/evil.js',
    '+bar();',
  ].join('\n');
  assert.deepEqual(findOutOfScopePaths(diff, ['src/main.js']), []);
});

test('a filesList that is not an array returns nothing', () => {
  const diff = [
    'diff --git a/src/main.js b/src/main.js',
    'index abc1234..def5678 100644',
    '--- a/src/main.js',
    '+++ b/src/main.js',
    '@@ -1 +1 @@',
    '-a',
    '+b',
  ].join('\n');
  assert.deepEqual(findOutOfScopePaths(diff, undefined), []);
  assert.deepEqual(findOutOfScopePaths(diff, 'src/main.js'), []);
});

test('a null diff returns an empty array', () => {
  assert.deepEqual(findOutOfScopePaths(null, ['a.js']), []);
});

test('the same out-of-scope path in two separate headers is reported once', () => {
  const diff = [
    'diff --git a/extra.js b/extra.js',
    'index abc..def 100644',
    '--- a/extra.js',
    '+++ b/extra.js',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    'diff --git a/extra.js b/extra.js',
    'index abc..def 100644',
    '--- a/extra.js',
    '+++ b/extra.js',
    '@@ -1 +1 @@',
    '-c',
    '+d',
  ].join('\n');
  assert.deepEqual(findOutOfScopePaths(diff, []), ['extra.js']);
});
