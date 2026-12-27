'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { findErrorPaths, checkAcceptanceLineClaims } = require('../src/principle-error-path.js');

const LOG_ONLY_DIFF = [
  'diff --git a/src/foo.js b/src/foo.js',
  'index 111..222 100644',
  '--- a/src/foo.js',
  '+++ b/src/foo.js',
  '@@ -1,3 +1,7 @@',
  ' function run() {',
  '-  doIt();',
  '+  try {',
  '+    doIt();',
  '+  } catch (err) {',
  '+    console.log(err);',
  '+  }',
  ' }',
].join('\n');

const RESPONSE_DIFF = [
  'diff --git a/src/bar.js b/src/bar.js',
  '--- a/src/bar.js',
  '+++ b/src/bar.js',
  '@@ -10,2 +10,5 @@',
  ' try {',
  ' work();',
  '+} catch (err) {',
  '+  return null;',
  '+}',
].join('\n');

const ROUTE_DIFF = [
  'diff --git a/src/routes.js b/src/routes.js',
  '--- /dev/null',
  '+++ b/src/routes.js',
  '@@ -0,0 +1,5 @@',
  '+app.get(route, (req, res) => {',
  '+  try { go(); } catch (err) {',
  '+    res.status(500).send(x);',
  '+  }',
  '+});',
].join('\n');

const MALFORMED_DIFF = [
  'diff --git a/src/q.js b/src/q.js',
  '+++ b/src/q.js',
  '@@ broken @@',
  '+} catch (err) {',
].join('\n');

test('added error path with only a log line has hasResponse false', () => {
  assert.deepEqual(findErrorPaths(LOG_ONLY_DIFF), [
    { file: 'src/foo.js', line: 4, hasResponse: false, hasRoute: false },
  ]);
});

test('added error path followed by a return line has hasResponse true', () => {
  assert.deepEqual(findErrorPaths(RESPONSE_DIFF), [
    { file: 'src/bar.js', line: 12, hasResponse: true, hasRoute: false },
  ]);
});

test('error path inside a route registration sets hasRoute true', () => {
  assert.deepEqual(findErrorPaths(ROUTE_DIFF), [
    { file: 'src/routes.js', line: 2, hasResponse: true, hasRoute: true },
  ]);
});

test('unparseable hunk header is returned as a skipped record', () => {
  const records = findErrorPaths(MALFORMED_DIFF);
  assert.equal(records.length, 1);
  assert.equal(records[0].skipped, true);
  assert.equal(records[0].reason, 'unparseable hunk header');
});

test('acceptance claims outside the new-side hunk are returned with ranges and skipped lines', () => {
  const acceptance = [
    'src/foo.js:5 logs the failure',
    'src/foo.js:40 is outside the hunk',
    'src/bar.js:12 has no hunk in this diff',
    'line 3 names no file',
  ].join('\n');
  const result = checkAcceptanceLineClaims(acceptance, LOG_ONLY_DIFF);
  assert.deepEqual(result.outside, [
    { file: 'src/foo.js', line: 40, text: 'src/foo.js:40 is outside the hunk' },
    { file: 'src/bar.js', line: 12, text: 'src/bar.js:12 has no hunk in this diff' },
  ]);
  assert.deepEqual(result.ranges, { 'src/foo.js': [{ start: 1, end: 7 }] });
  assert.deepEqual(result.skipped, [{ text: 'line 3 names no file', reason: 'no file path' }]);
});

test('module source contains no require calls', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'principle-error-path.js'), 'utf8');
  assert.doesNotMatch(src, /require\(/);
});
