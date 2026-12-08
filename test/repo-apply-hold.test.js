'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { classifyStatus, isGeneratedPath } = require('../src/lib/apply-clone-dirt.js');

// Verify the known-generated classification is preserved: paths that match
// GENERATED_RE must land in `generated`, never in the repo-level hold result.
test('classifyStatus: __pycache__ and .py[co] files are classified as generated, not as repo-level hold', () => {
  const porcelain = [
    ' M __pycache__/a.cpython-312.pyc',
    ' D __pycache__/b.pyc',
    ' M src/lib/x.pyo',
    ' M docs/out.html',
    ' M src/app.js',
  ].join('\n');

  const c = classifyStatus(porcelain);

  // Known-generated paths are recovered/restored, never held at repo level.
  assert.deepEqual(c.generated, ['__pycache__/a.cpython-312.pyc', '__pycache__/b.pyc', 'src/lib/x.pyo']);

  // Non-generated dirt triggers the repo-level result.
  assert.ok(c.repoResult, 'expected repoResult when non-generated dirt is present');
  assert.equal(c.repoResult.reason, 'unattributable-dirt');
  assert.deepEqual(c.repoResult.files, ['docs/out.html', 'src/app.js']);
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(c.repoResult.timestamp), `timestamp looks ISO: ${c.repoResult.timestamp}`);

  // Back-compat: `other` still carries raw porcelain lines for callers that
  // predate the repoResult field.
  assert.equal(c.other.length, 2);
});

test('classifyStatus: only generated dirt -> no repoResult (preserves current behaviour)', () => {
  const porcelain = ' M __pycache__/a.pyc\n D __pycache__/b.pyo';
  const c = classifyStatus(porcelain);
  assert.deepEqual(c.generated, ['__pycache__/a.pyc', '__pycache__/b.pyo']);
  assert.equal(c.other.length, 0);
  assert.equal(c.repoResult, undefined, 'no repoResult when all dirt is known-generated');
});

test('classifyStatus: empty input -> no repoResult', () => {
  const c = classifyStatus('');
  assert.deepEqual(c.generated, []);
  assert.deepEqual(c.other, []);
  assert.equal(c.repoResult, undefined);
});

test('isGeneratedPath round-trip: every path in GENERATED_RE is generated, others are not', () => {
  const generatedPaths = [
    '__pycache__/a.pyc',
    'py/__pycache__/b.cpython-312.pyc',
    'a/b.pyc',
    'x.pyo',
    'deep/nested/__pycache__/c.pyc',
  ];
  const nonGeneratedPaths = [
    'README.md',
    'src/app.py',
    'Docs/CHANGE_REVIEW_CANDIDATES.md',
    'a/b.pycx', // not .py[co]
    'x.pyc.bak',                      // ends with .bak, not .py[co]
  ];
  for (const p of generatedPaths) assert.equal(isGeneratedPath(p), true, p);
  for (const p of nonGeneratedPaths) assert.equal(isGeneratedPath(p), false, p);
});
