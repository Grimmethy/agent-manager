'use strict';
// Unit tests for src/plan-path-resolver.js. Pure input only: no HOME, no state path, no network.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { resolvePlanPaths, formatPlanPathLines } = require('../src/plan-path-resolver.js');

test('R1 create-marked: a path named in createMarkers is create-marked', () => {
  const res = resolvePlanPaths({ citedPaths: ['src/new-thing.js'], createMarkers: ['src/new-thing.js'], trackedFiles: [] });
  assert.deepEqual(res, [{ path: 'src/new-thing.js', action: 'create-marked' }]);
});

test('R2 existing: an exact tracked path is existing', () => {
  const res = resolvePlanPaths({ citedPaths: ['src/a.js'], createMarkers: [], trackedFiles: ['src/a.js'] });
  assert.deepEqual(res, [{ path: 'src/a.js', action: 'existing' }]);
});

test('R3 corrected: unique case-insensitive basename match', () => {
  const res = resolvePlanPaths({ citedPaths: ['lib/Foo.js'], createMarkers: [], trackedFiles: ['src/foo.js'] });
  assert.deepEqual(res, [{ path: 'lib/Foo.js', action: 'corrected', from: 'lib/Foo.js', to: 'src/foo.js' }]);
});

test('R4 corrected-typo: unique basename at Levenshtein distance 1; distance 2 does not match', () => {
  const one = resolvePlanPaths({ citedPaths: ['src/fooo.js'], createMarkers: [], trackedFiles: ['src/foo.js'] });
  assert.deepEqual(one, [{ path: 'src/fooo.js', action: 'corrected-typo', from: 'src/fooo.js', to: 'src/foo.js' }]);
  const two = resolvePlanPaths({ citedPaths: ['src/fxxo.js'], createMarkers: [], trackedFiles: ['src/foo.js'] });
  assert.deepEqual(two, [{ path: 'src/fxxo.js', action: 'created-by-default' }]);
});

test('R5 created-by-default: no match at any level', () => {
  const res = resolvePlanPaths({ citedPaths: ['src/brand-new.js'], createMarkers: [], trackedFiles: ['src/other.txt'] });
  assert.deepEqual(res, [{ path: 'src/brand-new.js', action: 'created-by-default' }]);
});

test('R6 ambiguous: a basename tie lists every candidate', () => {
  const res = resolvePlanPaths({ citedPaths: ['src/data.js'], createMarkers: [], trackedFiles: ['a/data.js', 'b/Data.js'] });
  assert.equal(res.length, 1);
  assert.equal(res[0].action, 'ambiguous');
  assert.deepEqual([...res[0].candidates].sort(), ['a/data.js', 'b/Data.js']);
});

test('formatPlanPathLines emits only path and action, never from/to/candidates', () => {
  const lines = formatPlanPathLines([
    { path: 'lib/Foo.js', action: 'corrected', from: 'lib/Foo.js', to: 'src/foo.js' },
    { path: 'src/data.js', action: 'ambiguous', candidates: ['a/data.js', 'b/Data.js'] },
  ]);
  assert.deepEqual(lines, ['lib/Foo.js [corrected]', 'src/data.js [ambiguous]']);
});
