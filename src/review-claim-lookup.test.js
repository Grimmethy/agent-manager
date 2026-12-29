'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseAbsenceClaim, lookupName, hasRecordedFound, formatHistoryLine } = require('./review-claim-lookup.js');

const REPO_ROOT = path.join(__dirname, '..');

// A temp checkout with the given files written into it. The caller removes it.
function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-claim-lookup-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return root;
}

const JS_SOURCE = [
  'function helper(a) {',
  '  return a;',
  '}',
  '',
  'class Store {',
  '  ping(x) {',
  '    return x;',
  '  }',
  '}',
  '',
  'const api = {',
  '  send: function (msg) {',
  '    return msg;',
  '  },',
  '};',
  '',
  'const LIMIT = 3;',
  '',
].join('\n');

const PY_SOURCE = [
  'def load(path):',
  '    return path',
  '',
  'class Cache:',
  '    pass',
  '',
  'MAX_ITEMS = 5',
  '',
].join('\n');

test('parses the name and file from a reason with a backticked name', () => {
  assert.deepEqual(
    parseAbsenceClaim('`annotate_reverify` has no such function in python/dashboard/branch_reverify.py'),
    { name: 'annotate_reverify', file: 'python/dashboard/branch_reverify.py' },
  );
});

test('parses a reason with no file as a null file', () => {
  assert.deepEqual(parseAbsenceClaim('`foo` does not exist'), { name: 'foo', file: null });
});

test('accepts each of the four phrases', () => {
  assert.equal(parseAbsenceClaim('`a1` doesn\'t exist in src/a.js').name, 'a1');
  assert.equal(parseAbsenceClaim('`b2` is non-existent in src/b.py').name, 'b2');
  assert.equal(parseAbsenceClaim('`c3` has no such symbol in src/c.js').name, 'c3');
  assert.equal(parseAbsenceClaim('`d4` does not exist in src/d.js').file, 'src/d.js');
});

test('reads an unticked name just before the phrase', () => {
  assert.deepEqual(parseAbsenceClaim('loadThing does not exist in src/x.js'), { name: 'loadThing', file: 'src/x.js' });
});

test('returns null for a reason with none of the phrases', () => {
  assert.equal(parseAbsenceClaim('`foo` is defined in src/x.js'), null);
  assert.equal(parseAbsenceClaim(''), null);
  assert.equal(parseAbsenceClaim(null), null);
});

test('a phrase with nothing before it yields a null name', () => {
  assert.deepEqual(parseAbsenceClaim('does not exist in src/x.js'), { name: null, file: 'src/x.js' });
});

test('a stop word before the phrase is never read as the name (it)', () => {
  assert.deepEqual(parseAbsenceClaim('it does not exist in src/x.js'), { name: null, file: 'src/x.js' });
});

test('a stop word before the phrase is never read as the name (function)', () => {
  assert.deepEqual(parseAbsenceClaim('function does not exist in src/x.js'), { name: null, file: 'src/x.js' });
});

test('finds a JavaScript function, class method, object method and const', () => {
  const root = fixture({ 'src/mod.js': JS_SOURCE });
  try {
    const at = (name) => lookupName({ name, file: 'src/mod.js', repoRoot: root, diff: '' });
    assert.deepEqual(at('helper'), { status: 'found', line: 1, kind: 'function' });
    assert.deepEqual(at('Store'), { status: 'found', line: 5, kind: 'class' });
    assert.deepEqual(at('ping'), { status: 'found', line: 6, kind: 'method' });
    assert.deepEqual(at('send'), { status: 'found', line: 12, kind: 'method' });
    assert.deepEqual(at('LIMIT'), { status: 'found', line: 17, kind: 'const' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('finds a Python def, class and column-0 constant', () => {
  const root = fixture({ 'tools/m.py': PY_SOURCE });
  try {
    const at = (name) => lookupName({ name, file: 'tools/m.py', repoRoot: root, diff: '' });
    assert.deepEqual(at('load'), { status: 'found', line: 1, kind: 'def' });
    assert.deepEqual(at('Cache'), { status: 'found', line: 4, kind: 'class' });
    assert.deepEqual(at('MAX_ITEMS'), { status: 'found', line: 7, kind: 'constant' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('returns not-found for a name absent from the file', () => {
  const root = fixture({ 'src/mod.js': JS_SOURCE });
  try {
    assert.deepEqual(lookupName({ name: 'missingThing', file: 'src/mod.js', repoRoot: root, diff: '' }), { status: 'not-found' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('returns unreadable for a missing path with no added diff lines', () => {
  const root = fixture({});
  try {
    assert.deepEqual(lookupName({ name: 'x', file: 'src/nope.js', repoRoot: root, diff: '' }), { status: 'unreadable' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('finds a name present only in an added diff line, with its new-side line number', () => {
  const root = fixture({ 'src/mod.js': 'const keep = 1;\n' });
  const diff = [
    'diff --git a/src/mod.js b/src/mod.js',
    '--- a/src/mod.js',
    '+++ b/src/mod.js',
    '@@ -1,1 +1,2 @@',
    ' const keep = 1;',
    '+function addedOnly() {}',
    '',
  ].join('\n');
  try {
    assert.deepEqual(lookupName({ name: 'addedOnly', file: 'src/mod.js', repoRoot: root, diff }), { status: 'found', line: 2, kind: 'function' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('finds a name added to a file that is not on disk', () => {
  const root = fixture({});
  const diff = '+++ b/src/new.js\n@@ -0,0 +1 @@\n+const fresh = 2;\n';
  try {
    assert.deepEqual(lookupName({ name: 'fresh', file: 'src/new.js', repoRoot: root, diff }), { status: 'found', line: 1, kind: 'const' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('finds annotate_reverify at line 171 of python/dashboard/branch_reverify.py on this checkout', () => {
  assert.deepEqual(
    lookupName({ name: 'annotate_reverify', file: 'python/dashboard/branch_reverify.py', repoRoot: REPO_ROOT, diff: '' }),
    { status: 'found', line: 171, kind: 'def' },
  );
});

test('the repeat check is true only for a matching found line', () => {
  const found = formatHistoryLine({ name: 'foo', file: 'src/a.js', status: 'found', line: 3, kind: 'function' });
  assert.equal(hasRecordedFound([found], 'foo', 'src/a.js'), true);
  assert.equal(hasRecordedFound([formatHistoryLine({ name: 'foo', file: 'src/a.js', status: 'not-found' })], 'foo', 'src/a.js'), false);
  assert.equal(hasRecordedFound([found], 'bar', 'src/a.js'), false);
  assert.equal(hasRecordedFound([found], 'foo', 'src/b.js'), false);
  assert.equal(hasRecordedFound([], 'foo', 'src/a.js'), false);
  assert.equal(hasRecordedFound(undefined, 'foo', 'src/a.js'), false);
});

test('a no-file history line matches only a no-file check', () => {
  const line = formatHistoryLine({ name: 'foo', file: null, status: 'found', line: 1, kind: 'const' });
  assert.equal(line, 'review-claim-lookup name=foo file=- status=found line=1 kind=const');
  assert.equal(hasRecordedFound([line], 'foo', null), true);
  assert.equal(hasRecordedFound([line], 'foo', 'src/a.js'), false);
});
