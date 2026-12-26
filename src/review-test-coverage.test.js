'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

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

// --- the default file lister (2026-11-30): every test above injects listFiles, so the real one was never run ---
const fsReal = require('node:fs');
const osReal = require('node:os');
const pathReal = require('node:path');
function repoWith(files) {
  const root = fsReal.mkdtempSync(pathReal.join(osReal.tmpdir(), 'rtc-'));
  for (const rel of files) { fsReal.mkdirSync(pathReal.dirname(pathReal.join(root, rel)), { recursive: true }); fsReal.writeFileSync(pathReal.join(root, rel), 'x\n'); }
  return root;
}

test('default lister: folders are read inside repoRoot, not inside the process folder', () => {
  const { testCoverageVerdict: verdict } = require('./review-test-coverage.js');
  const repo = repoWith(['web/a.js', 'web/a.test.js', 'web/b.js', 'lib/c.js']);
  const prev = process.cwd();
  process.chdir(osReal.tmpdir());                      // a process folder that has no web/ and no lib/
  try {
    const needs = verdict({ changedFiles: [{ path: 'web/b.js', status: 'modified' }], taskText: '', repoRoot: repo });
    assert.deepStrictEqual([needs.needsTest, needs.files], [true, ['web/b.js']]);
    const covered = verdict({ changedFiles: [{ path: 'web/a.js', status: 'modified' }], taskText: '', repoRoot: repo });
    assert.strictEqual(covered.needsTest, false);
    const noTestsThere = verdict({ changedFiles: [{ path: 'lib/c.js', status: 'modified' }], taskText: '', repoRoot: repo });
    assert.strictEqual(noTestsThere.needsTest, false, 'a folder with no test file asks for none');
  } finally { process.chdir(prev); }
});

test('default lister: a folder that does not exist, a new folder in the diff, or no repo root never throws and asks for no test', () => {
  const { testCoverageVerdict: verdict, defaultListFiles } = require('./review-test-coverage.js');
  const repo = repoWith(['src/a.js']);
  for (const p of ['brand/new/dir/x.js', 'src/api/client.ts', 'x.js']) assert.strictEqual(verdict({ changedFiles: [{ path: p, status: 'added' }], taskText: '', repoRoot: repo }).needsTest, false, p);
  assert.strictEqual(verdict({ changedFiles: [{ path: 'src/a.js', status: 'modified' }], taskText: '', repoRoot: undefined }).needsTest, false);
  assert.deepStrictEqual(defaultListFiles(repo)('nope'), []);
  assert.deepStrictEqual(defaultListFiles(undefined)('src'), [], 'no repo root: the process folder is not read');
  assert.deepStrictEqual(defaultListFiles(repo)(pathReal.join(repo, 'src')), ['a.js'], 'an absolute folder is read as it is');
});

test('default lister: a Python change is judged by the tests folder of ITS repo', () => {
  const { testCoverageVerdict: verdict } = require('./review-test-coverage.js');
  const withTests = repoWith(['server/core/status.py', 'tests/test_status.py']);
  const without = repoWith(['server/core/status.py']);
  assert.strictEqual(verdict({ changedFiles: [{ path: 'server/core/status.py', status: 'modified' }], taskText: '', repoRoot: withTests }).needsTest, false, 'tests/test_status.py covers a modified status.py');
  assert.strictEqual(verdict({ changedFiles: [{ path: 'server/core/other.py', status: 'modified' }], taskText: '', repoRoot: withTests }).needsTest, true, 'no test_other.py: a test is asked for');
  assert.strictEqual(verdict({ changedFiles: [{ path: 'server/core/status.py', status: 'added' }], taskText: '', repoRoot: withTests }).needsTest, true, 'an ADDED file is not covered by a name match');
  assert.strictEqual(verdict({ changedFiles: [{ path: 'server/core/status.py', status: 'modified' }], taskText: '', repoRoot: without }).needsTest, false);
});

