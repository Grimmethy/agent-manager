'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { testCoverageVerdict } = require('./review-test-coverage.js');

const EMPTY_LIST = () => [];

// Rule 1: only docs/config/etc changed -> no code change
test('Rule 1: only docs/config files changed -> needsTest false, reason "no code change"', () => {
  const result = testCoverageVerdict({
    changedFiles: [
      { path: 'docs/readme.md', status: 'added' },
      { path: 'config/settings.json', status: 'modified' },
    ],
    taskText: '',
    repoRoot: '/r',
    listFiles: EMPTY_LIST,
  });
  assert.equal(result.needsTest, false);
  assert.deepEqual(result.files, []);
  assert.equal(result.reason, 'no code change');
});

// Rule 1: deleted file -> no code change
test('Rule 1: only a deleted file changed -> needsTest false, reason "no code change"', () => {
  const result = testCoverageVerdict({
    changedFiles: [{ path: 'src/old.js', status: 'deleted' }],
    taskText: '',
    repoRoot: '/r',
    listFiles: EMPTY_LIST,
  });
  assert.equal(result.needsTest, false);
  assert.equal(result.reason, 'no code change');
});

// Rule 2: diff touches a test file (.test. in name)
test('Rule 2: diff touches a .test. file -> needsTest false, reason "the diff brings a test"', () => {
  const result = testCoverageVerdict({
    changedFiles: [{ path: 'src/foo.test.js', status: 'added' }],
    taskText: '',
    repoRoot: '/r',
    listFiles: EMPTY_LIST,
  });
  assert.equal(result.needsTest, false);
  assert.equal(result.reason, 'the diff brings a test');
});

// Rule 2: diff touches a test file (_test. in name)
test('Rule 2: diff touches a _test. file -> needsTest false, reason "the diff brings a test"', () => {
  const result = testCoverageVerdict({
    changedFiles: [{ path: 'src/foo_test.js', status: 'added' }],
    taskText: '',
    repoRoot: '/r',
    listFiles: EMPTY_LIST,
  });
  assert.equal(result.needsTest, false);
  assert.equal(result.reason, 'the diff brings a test');
});

// Rule 3: taskText has the override line
test('Rule 3: taskText has "Tests: none needed because ..." -> uses that as reason', () => {
  const result = testCoverageVerdict({
    changedFiles: [{ path: 'src/foo.js', status: 'modified' }],
    taskText: 'Some task text\nTests: none needed because this is a refactor\nMore text',
    repoRoot: '/r',
    listFiles: EMPTY_LIST,
  });
  assert.equal(result.needsTest, false);
  assert.equal(result.reason, 'this is a refactor');
});

// Rule 4: code file with existing test of its kind but not covered -> needsTest true
test('Rule 4: code file with test of its kind but not covered -> needsTest true', () => {
  const listFiles = (dir) => {
    if (dir.includes('src')) return ['bar.test.js', 'bar.js'];
    return [];
  };
  const result = testCoverageVerdict({
    changedFiles: [{ path: 'src/foo.js', status: 'added' }],
    taskText: '',
    repoRoot: '/r',
    listFiles,
  });
  assert.equal(result.needsTest, true);
  assert.ok(result.files.includes('src/foo.js'));
  assert.match(result.reason, /needs a test/);
});

// Rule 5: modified file covered by existing test -> skipped
test('Rule 5: modified file covered by same-folder test -> needsTest false', () => {
  const listFiles = (dir) => {
    if (dir.includes('src')) return ['foo.test.js', 'bar.js'];
    return [];
  };
  const result = testCoverageVerdict({
    changedFiles: [{ path: 'src/foo.js', status: 'modified' }],
    taskText: '',
    repoRoot: '/r',
    listFiles,
  });
  assert.equal(result.needsTest, false);
  assert.deepEqual(result.files, []);
});

// Bonus: front-end file (.tsx) in a folder with no test -> needsTest false
test('Bonus: .tsx file in a folder with no test pattern -> needsTest false (no kind coverage)', () => {
  const listFiles = (dir) => {
    if (dir.includes('src')) return ['utils.ts'];
    return [];
  };
  const result = testCoverageVerdict({
    changedFiles: [{ path: 'src/component.tsx', status: 'added' }],
    taskText: '',
    repoRoot: '/r',
    listFiles,
  });
  assert.equal(result.needsTest, false);
  assert.deepEqual(result.files, []);
});
