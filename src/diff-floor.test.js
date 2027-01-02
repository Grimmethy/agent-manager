'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { floorViolations, REMOVED_ASSERTION_NET, TEST_FILE_PATTERNS, EXEMPT_PREFIXES } = require('./diff-floor.js');

const kinds = (v) => v.map((x) => x.kind);

test('constants are exported', () => {
  assert.equal(REMOVED_ASSERTION_NET, 2);
  assert.ok(TEST_FILE_PATTERNS.length > 0);
  assert.deepEqual(EXEMPT_PREFIXES, ['fixtures/', 'vendor/', 'node_modules/']);
});

test('added skip in a test file is reported with file, line and text', () => {
  const diff = [
    'diff --git a/src/foo.test.js b/src/foo.test.js',
    'index 1..2 100644',
    '--- a/src/foo.test.js',
    '+++ b/src/foo.test.js',
    '@@ -1,3 +1,3 @@',
    " const a = 1;",
    "-it('works', () => {});",
    "+it.skip('works', () => {});",
    " it('other', () => {});",
  ].join('\n');
  const v = floorViolations(diff, { task: {} });
  const skip = v.filter((x) => x.kind === 'added-skip');
  assert.equal(skip.length, 1);
  assert.equal(skip[0].file, 'src/foo.test.js');
  assert.equal(skip[0].line, 2);
  assert.equal(skip[0].text, "it.skip('works', () => {});");
});

test('the same added skip in a non-test file is not added-skip', () => {
  const diff = [
    'diff --git a/src/foo.js b/src/foo.js',
    '--- a/src/foo.js',
    '+++ b/src/foo.js',
    '@@ -1,1 +1,2 @@',
    ' const a = 1;',
    "+it.skip('works', () => {});",
  ].join('\n');
  assert.deepEqual(kinds(floorViolations(diff, { task: {} })).filter((k) => k === 'added-skip'), []);
});

test('a - line removing a skip is not a violation', () => {
  const diff = [
    'diff --git a/src/foo.test.js b/src/foo.test.js',
    '--- a/src/foo.test.js',
    '+++ b/src/foo.test.js',
    '@@ -1,2 +1,2 @@',
    "-it.skip('works', () => {});",
    "+it('works', () => {});",
    ' done();',
  ].join('\n');
  assert.deepEqual(floorViolations(diff, { task: {} }), []);
});

test('whole-file deletion of a test file is deleted-test-file unless named with remove', () => {
  const diff = [
    'diff --git a/src/foo.test.js b/src/foo.test.js',
    'deleted file mode 100644',
    '--- a/src/foo.test.js',
    '+++ /dev/null',
    '@@ -1,1 +0,0 @@',
    "-it('works', () => {});",
  ].join('\n');
  const v = floorViolations(diff, { task: { title: 'Fix the parser' } });
  assert.deepEqual(kinds(v), ['deleted-test-file']);
  assert.equal(v[0].file, 'src/foo.test.js');
  assert.deepEqual(floorViolations(diff, { task: { title: 'Remove src/foo.test.js' } }), []);
});

test('a delete plus an add of the same basename with equal assertion counts is a move', () => {
  const diff = [
    'diff --git a/src/foo.test.js b/src/foo.test.js',
    'deleted file mode 100644',
    '--- a/src/foo.test.js',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-assert.equal(x, 1);',
    '-expect(y).toBe(2);',
    'diff --git a/lib/foo.test.js b/lib/foo.test.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/lib/foo.test.js',
    '@@ -0,0 +1,2 @@',
    '+assert.equal(x, 1);',
    '+expect(y).toBe(2);',
  ].join('\n');
  assert.deepEqual(floorViolations(diff, { task: {} }), []);
});

test('fixtures and vendor paths are ignored', () => {
  const diff = [
    'diff --git a/fixtures/x.test.js b/fixtures/x.test.js',
    '--- a/fixtures/x.test.js',
    '+++ b/fixtures/x.test.js',
    '@@ -1,1 +1,1 @@',
    "+it.skip('x', () => {});",
  ].join('\n');
  assert.deepEqual(floorViolations(diff, { task: {} }), []);
});

test('two removed assertions and none added give one removed-assertions entry at the first removed line', () => {
  const diff = [
    'diff --git a/src/foo.test.js b/src/foo.test.js',
    '--- a/src/foo.test.js',
    '+++ b/src/foo.test.js',
    '@@ -1,5 +1,3 @@',
    " it('a', () => {",
    '-  assert.equal(x, 1);',
    '-  expect(y).toBe(2);',
    '   done();',
    ' });',
  ].join('\n');
  const v = floorViolations(diff, { task: {} });
  assert.equal(v.length, 1);
  assert.equal(v[0].kind, 'removed-assertions');
  assert.equal(v[0].line, 2);
  assert.equal(v[0].file, 'src/foo.test.js');
});

test('two removed assertions and one added is not a violation', () => {
  const diff = [
    'diff --git a/src/foo.test.js b/src/foo.test.js',
    '--- a/src/foo.test.js',
    '+++ b/src/foo.test.js',
    '@@ -1,4 +1,4 @@',
    '-  assert.equal(x, 1);',
    '-  expect(y).toBe(2);',
    '+  assert.ok(z);',
    '   done();',
  ].join('\n');
  assert.deepEqual(floorViolations(diff, { task: {} }), []);
});

test('a hunk body line before any @@ header throws', () => {
  const diff = 'diff --git a/src/x.js b/src/x.js\n+stray line';
  assert.throws(() => floorViolations(diff, { task: {} }), /malformed diff/);
});
