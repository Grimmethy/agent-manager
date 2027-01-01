'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { findUncalledModules, assertNoUncalledModules } = require('./split-caller-check.js');

// Repo root = the directory above src/. Existing fixture: src/split-chain.js.
const REPO = path.resolve(__dirname, '..');
const NEW = 'src/no-such-module-for-check.js';

test('new module no later piece requires is reported with its piece index', () => {
  const pieces = [
    { text: 'add the helper', Files: [NEW] },
    { text: 'unrelated edit', Files: ['src/split-chain.js'] },
  ];
  assert.deepEqual(findUncalledModules(pieces, REPO), [{ module: NEW, pieceIndex: 0 }]);
});

test('module required by a later text is not reported', () => {
  const pieces = [
    { text: 'add the helper', Files: [NEW] },
    { text: `wire it in: require('${NEW}')`, Files: ['src/split-chain.js'] },
  ];
  assert.deepEqual(findUncalledModules(pieces, REPO), []);
});

test('module required by a later Files line is not reported', () => {
  const pieces = [
    { text: 'add the helper', Files: [NEW] },
    { text: 'use it', Files: [NEW, 'src/split-chain.js'] },
  ];
  assert.deepEqual(findUncalledModules(pieces, REPO), []);
});

test('existing path is not reported', () => {
  const pieces = [{ text: 'edit chain', Files: ['src/split-chain.js'] }];
  assert.deepEqual(findUncalledModules(pieces, REPO), []);
});

test('piece with no Files does not throw', () => {
  const pieces = [{ text: 'run the tests' }, { text: 'more text' }];
  assert.deepEqual(findUncalledModules(pieces, REPO), []);
});

test('non-array Files throws TypeError', () => {
  const pieces = [{ text: 'bad', Files: 'src/split-chain.js' }];
  assert.throws(() => findUncalledModules(pieces, REPO), TypeError);
});

test('assertNoUncalledModules throws UNCALLED_NEW_MODULE for an uncalled new module', () => {
  const pieces = [
    { text: 'add the helper', Files: [NEW] },
    { text: 'unrelated', Files: ['src/split-chain.js'] },
  ];
  assert.throws(
    () => assertNoUncalledModules(pieces, REPO),
    (err) => err.code === 'UNCALLED_NEW_MODULE' && err.uncalled[0].module === NEW,
  );
});

test('assertNoUncalledModules does not throw when a later piece requires the module', () => {
  const pieces = [
    { text: 'add the helper', Files: [NEW] },
    { text: 'use it', Files: [NEW] },
  ];
  assert.equal(assertNoUncalledModules(pieces, REPO), undefined);
});
