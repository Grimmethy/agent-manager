'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { underNegatedHeading, isUnsafeSplitPath, normalizeSplitPath, splitPieceList } = require('./fact-checker-paths.js');

test('isUnsafeSplitPath flags absolute, drive-letter and parent-traversal paths', () => {
  assert.equal(isUnsafeSplitPath('/etc/x'), true);
  assert.equal(isUnsafeSplitPath('C:/x'), true);
  assert.equal(isUnsafeSplitPath('a/../b'), true);
  assert.equal(isUnsafeSplitPath('a\\..\\b'), true);
  assert.equal(isUnsafeSplitPath('src/a.js'), false);
});

test('normalizeSplitPath converts backslashes and strips a leading ./', () => {
  assert.equal(normalizeSplitPath('./src\\a.js'), 'src/a.js');
  assert.equal(normalizeSplitPath('src/a.js'), 'src/a.js');
});

test('underNegatedHeading is true for a bullet under an out-of-scope heading', () => {
  const text = 'Out of scope:\n- create src/x.js';
  const idx = text.indexOf('- create');
  assert.equal(underNegatedHeading(text, idx), true);
});

test('underNegatedHeading is false for a bullet under a plain Files heading', () => {
  const text = 'Files:\n- src/x.js';
  const idx = text.indexOf('- src/x.js');
  assert.equal(underNegatedHeading(text, idx), false);
});

test('splitPieceList returns [] for a non-object input', () => {
  assert.deepEqual(splitPieceList(null), []);
  assert.deepEqual(splitPieceList('decompose'), []);
});

test('splitPieceList returns [] for an implemented record even with candidateSplitProposals', () => {
  assert.deepEqual(
    splitPieceList({ adhocResolution: 'implemented', candidateSplitProposals: ['a', 'b'] }),
    [],
  );
});

test('splitPieceList returns subTaskProposals in preference to candidateSplitProposals', () => {
  assert.deepEqual(
    splitPieceList({
      adhocResolution: 'decompose',
      subTaskProposals: ['sub'],
      candidateSplitProposals: ['cand'],
    }),
    ['sub'],
  );
});

test('splitPieceList falls back to candidateSplitProposals when there are no subTaskProposals', () => {
  assert.deepEqual(
    splitPieceList({ adhocResolution: 'decompose', candidateSplitProposals: ['cand'] }),
    ['cand'],
  );
});

test('splitPieceList parses JSON-string list fields and returns [] for invalid JSON', () => {
  assert.deepEqual(
    splitPieceList({ adhocResolution: 'decompose', candidateSplitProposals: '[1,2]' }),
    [1, 2],
  );
  assert.deepEqual(
    splitPieceList({ adhocResolution: 'decompose', candidateSplitProposals: '{not json' }),
    [],
  );
});
