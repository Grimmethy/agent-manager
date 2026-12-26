'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Regression tests for diff-extractor.js's findUnifiedDiff: a unified diff whose last
// hunk ends on a whitespace-only context line must come back intact (trailing spaces
// kept, one trailing newline), so git apply --check accepts it.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { findUnifiedDiff } = require('./diff-extractor.js');

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
}

// Tracked file whose last line is 12 spaces (whitespace-only).
function makeRepo() {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-extractor-test-repo-'));
  git(['init', '-q'], repoDir);
  git(['config', 'user.email', 'test@example.com'], repoDir);
  git(['config', 'user.name', 'Test'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'line1\nline2\n' + ' '.repeat(12) + '\n');
  git(['add', 'tracked.txt'], repoDir);
  git(['commit', '-q', '-m', 'init'], repoDir);
  return repoDir;
}

// The hunk changes line2; its final context line is ' ' + 12 spaces = 13 spaces.
const RAW_DIFF = [
  'diff --git a/tracked.txt b/tracked.txt',
  'index 1234567..89abcde 100644',
  '--- a/tracked.txt',
  '+++ b/tracked.txt',
  '@@ -1,3 +1,3 @@',
  ' line1',
  '-line2',
  '+changed',
  ' '.repeat(13),
].join('\n') + '\n';

test('findUnifiedDiff keeps a trailing whitespace-only context line intact', () => {
  const result = findUnifiedDiff({ rawDiff: RAW_DIFF });
  assert.ok(result.endsWith(' '.repeat(13) + '\n'), `got tail ${JSON.stringify(result.slice(-20))}`);
  const repoDir = makeRepo();
  const patchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-extractor-test-patch-'));
  try {
    const patchFile = path.join(patchDir, 'change.patch');
    fs.writeFileSync(patchFile, result);
    git(['apply', '--check', patchFile], repoDir);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(patchDir, { recursive: true, force: true });
  }
});

test('findUnifiedDiff returns empty string for a task with no rawDiff', () => {
  assert.equal(findUnifiedDiff({}), '');
});

test('findUnifiedDiff returns empty string for empty rawDiff', () => {
  assert.equal(findUnifiedDiff({ rawDiff: '' }), '');
});
