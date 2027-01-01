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

test('catch whose only call is console.error with return text has hasResponse false', () => {
  const diff = [
    'diff --git a/src/x.js b/src/x.js',
    '--- a/src/x.js',
    '+++ b/src/x.js',
    '@@ -1,2 +1,5 @@',
    ' function f() {',
    '+  try { go(); } catch (e) {',
    "+    console.error('could not return value');",
    '+  }',
    ' }',
  ].join('\n');
  const records = findErrorPaths(diff);
  assert.equal(records.length, 1);
  assert.equal(records[0].line, 2);
  assert.equal(records[0].hasResponse, false);
});

test('an added if (err) and if (error) branch are error-path openers', () => {
  const diff = [
    'diff --git a/src/y.js b/src/y.js',
    '--- a/src/y.js',
    '+++ b/src/y.js',
    '@@ -1,1 +1,6 @@',
    ' const x = 1;',
    '+if (err) {',
    '+  logger.warn(err);',
    '+  res.status(500).send();',
    '+}',
    '+if (error) {',
    '+  logger.warn(error);',
    '+}',
  ].join('\n');
  const records = findErrorPaths(diff);
  assert.deepEqual(records, [
    { file: 'src/y.js', line: 2, hasResponse: true, hasRoute: false },
    { file: 'src/y.js', line: 6, hasResponse: false, hasRoute: false },
  ]);
});

test('module source contains no require calls', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'principle-error-path.js'), 'utf8');
  assert.doesNotMatch(src, /require\(/);
});

function singleCatchDiff(responseLine) {
  return [
    'diff --git a/src/t.js b/src/t.js',
    '--- a/src/t.js',
    '+++ b/src/t.js',
    '@@ -1,1 +1,3 @@',
    ' ok();',
    '+} catch (err) {',
    `+  ${responseLine}`,
    '+}',
  ].join('\n');
}

const RESPONSE_CASES = [
  ['return', 'return x;'],
  ['throw', "throw new Error('x');"],
  ['res.status', 'res.status(500);'],
  ['res.send', 'res.send(x);'],
  ['res.json', 'res.json(x);'],
  ['reply.end', 'reply.end();'],
  ['res.sendStatus', 'res.sendStatus(500);'],
  ['reject', 'reject(err);'],
  ['next', 'next(err);'],
  ['.status(', 'this.status(404);'],
];

for (const [name, line] of RESPONSE_CASES) {
  test(`catch followed by a ${name} line has hasResponse true`, () => {
    const records = findErrorPaths(singleCatchDiff(line));
    assert.deepEqual(records[0], { file: 'src/t.js', line: 2, hasResponse: true, hasRoute: false });
  });
}

test('catch followed only by a console.error line that mentions next( has hasResponse false', () => {
  const records = findErrorPaths(singleCatchDiff("console.error('next(x) and return');"));
  assert.deepEqual(records, [
    { file: 'src/t.js', line: 2, hasResponse: false, hasRoute: false },
  ]);
});

test('two catch blocks in one hunk: the early stop keeps the first one without a response', () => {
  const diff = [
    'diff --git a/src/b2.js b/src/b2.js',
    '--- a/src/b2.js',
    '+++ b/src/b2.js',
    '@@ -1,1 +1,7 @@',
    ' start();',
    '+} catch (a) {',
    '+  console.log(a);',
    '+} catch (b) {',
    '+  return null;',
    '+}',
  ].join('\n');
  assert.deepEqual(findErrorPaths(diff), [
    { file: 'src/b2.js', line: 2, hasResponse: false, hasRoute: false },
    { file: 'src/b2.js', line: 4, hasResponse: true, hasRoute: false },
  ]);
});

test('an added throw line is an error-path opener on its own', () => {
  const diff = [
    'diff --git a/src/th.js b/src/th.js',
    '--- a/src/th.js',
    '+++ b/src/th.js',
    '@@ -1,1 +1,2 @@',
    ' a();',
    "+throw new Error('x');",
  ].join('\n');
  assert.deepEqual(findErrorPaths(diff), [
    { file: 'src/th.js', line: 2, hasResponse: true, hasRoute: false },
  ]);
});

function routeDiff(routeLine) {
  return [
    'diff --git a/src/r.js b/src/r.js',
    '--- a/src/r.js',
    '+++ b/src/r.js',
    '@@ -0,0 +1,4 @@',
    `+${routeLine}`,
    '+try { go(); } catch (err) {',
    '+  return;',
    '+}',
  ].join('\n');
}

test('a router.post registration sets hasRoute true', () => {
  assert.deepEqual(findErrorPaths(routeDiff('router.post(route, (req, res) => {')), [
    { file: 'src/r.js', line: 2, hasResponse: true, hasRoute: true },
  ]);
});

test('a route.use registration sets hasRoute true', () => {
  assert.deepEqual(findErrorPaths(routeDiff('route.use(logger);')), [
    { file: 'src/r.js', line: 2, hasResponse: true, hasRoute: true },
  ]);
});

test('hasRoute is scoped to the hunk that registers the route', () => {
  const diff = [
    'diff --git a/src/h.js b/src/h.js',
    '--- a/src/h.js',
    '+++ b/src/h.js',
    '@@ -0,0 +1,1 @@',
    '+app.get(route, handler);',
    '@@ -10,0 +11,3 @@',
    '+try { go(); } catch (err) {',
    '+  return;',
    '+}',
  ].join('\n');
  assert.deepEqual(findErrorPaths(diff), [
    { file: 'src/h.js', line: 11, hasResponse: true, hasRoute: false },
  ]);
});

test('a hunk header with no count gives a one-line range', () => {
  const diff = [
    'diff --git a/src/foo.js b/src/foo.js',
    '--- a/src/foo.js',
    '+++ b/src/foo.js',
    '@@ -1 +5 @@',
    '+const z = 1;',
  ].join('\n');
  const result = checkAcceptanceLineClaims('src/foo.js:5 logs the failure', diff);
  assert.deepEqual(result.ranges, { 'src/foo.js': [{ start: 5, end: 5 }] });
  assert.deepEqual(result.outside, []);
});

test('a hunk with a zero new-side count gets no range', () => {
  const diff = [
    'diff --git a/src/z.js b/src/z.js',
    '--- a/src/z.js',
    '+++ b/src/z.js',
    '@@ -3,0 +4,0 @@',
  ].join('\n');
  const result = checkAcceptanceLineClaims('src/z.js:4 is claimed', diff);
  assert.deepEqual(result.ranges, {});
  assert.deepEqual(result.outside, [
    { file: 'src/z.js', line: 4, text: 'src/z.js:4 is claimed' },
  ]);
});
