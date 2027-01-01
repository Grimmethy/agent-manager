'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { testCoverageVerdict } = require('./review-test-coverage.js');

// code-characters layout: source in viewer/, tests in the repo's tests/ folder as <name>.test.mjs
const listWith = (tests, viewer) => (dir) => {
  if (dir === 'tests') return tests;
  if (dir === 'viewer') return viewer;
  return [];
};

test('.mjs: viewer/rules.mjs alone with no matching test needs a test', () => {
  const result = testCoverageVerdict({
    changedFiles: [{ path: 'viewer/rules.mjs', status: 'modified' }],
    taskText: '',
    repoRoot: '/r',
    listFiles: listWith(['other.test.mjs'], ['rules.mjs']),
  });
  assert.equal(result.needsTest, true);
  assert.deepEqual(result.files, ['viewer/rules.mjs']);
});

test('.mjs: the same diff with tests/rules.test.mjs in the diff passes', () => {
  const result = testCoverageVerdict({
    changedFiles: [
      { path: 'viewer/rules.mjs', status: 'modified' },
      { path: 'tests/rules.test.mjs', status: 'added' },
    ],
    taskText: '',
    repoRoot: '/r',
    listFiles: listWith([], ['rules.mjs']),
  });
  assert.equal(result.needsTest, false);
  assert.equal(result.reason, 'the diff brings a test');
});

test('.mjs: a modified viewer/rules.mjs covered by an existing tests/rules.test.mjs passes', () => {
  const result = testCoverageVerdict({
    changedFiles: [{ path: 'viewer/rules.mjs', status: 'modified' }],
    taskText: '',
    repoRoot: '/r',
    listFiles: listWith(['rules.test.mjs'], ['rules.mjs']),
  });
  assert.equal(result.needsTest, false);
  assert.deepEqual(result.files, []);
});

test('.mjs: a diff of only a .test.mjs file passes', () => {
  const result = testCoverageVerdict({
    changedFiles: [{ path: 'tests/rules.test.mjs', status: 'added' }],
    taskText: '',
    repoRoot: '/r',
    listFiles: listWith([], []),
  });
  assert.equal(result.needsTest, false);
  assert.equal(result.reason, 'the diff brings a test');
});

test('.mjs: no test of its kind anywhere -> not asked for a test (as .js)', () => {
  const result = testCoverageVerdict({
    changedFiles: [{ path: 'viewer/rules.mjs', status: 'modified' }],
    taskText: '',
    repoRoot: '/r',
    listFiles: listWith(['notes.md'], ['rules.mjs']),
  });
  assert.equal(result.needsTest, false);
});

test('.js: viewer/rules.js with a same-folder test of its kind still needs a test (unchanged)', () => {
  const listFiles = (dir) => (dir === 'viewer' ? ['other.test.js', 'rules.js'] : []);
  const result = testCoverageVerdict({
    changedFiles: [{ path: 'viewer/rules.js', status: 'modified' }],
    taskText: '',
    repoRoot: '/r',
    listFiles,
  });
  assert.equal(result.needsTest, true);
});
