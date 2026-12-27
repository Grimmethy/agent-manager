'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { classifyPatchFailure } = require('./patch-failure-classifier.js');

function withRepo(files, fn) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-classifier-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(repoRoot, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
    return fn(repoRoot);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
}

const CONFLICT_DIFF = [
  'diff --git a/src/target.js b/src/target.js',
  '--- a/src/target.js',
  '+++ b/src/target.js',
  '@@ -3,2 +3,2 @@',
  ' alpha',
  '-gamma',
  '+delta',
  ' beta',
  '',
].join('\n');

test('conflicting_edit does not throw and names the file and hunk line', () => {
  const content = 'one\ntwo\n+changed by another task\nfour\nfive\n';
  withRepo({ 'src/target.js': content }, (repoRoot) => {
    const result = classifyPatchFailure({ rawDiff: CONFLICT_DIFF, blockedReason: '', repoRoot });
    assert.strictEqual(result.classification, 'conflicting_edit');
    assert.ok(result.detail.includes('src/target.js'), result.detail);
    assert.ok(result.detail.endsWith('src/target.js:3'), result.detail);
    assert.ok(!result.detail.includes('?'), result.detail);
  });
});

test('stale_context is unchanged for context shifted to other lines', () => {
  const staleDiff = [
    'diff --git a/src/target.js b/src/target.js',
    '--- a/src/target.js',
    '+++ b/src/target.js',
    '@@ -1,2 +1,2 @@',
    ' alpha',
    ' beta',
    '',
  ].join('\n');
  withRepo({ 'src/target.js': 'x\ny\nalpha\nbeta\n' }, (repoRoot) => {
    const result = classifyPatchFailure({ rawDiff: staleDiff, blockedReason: '', repoRoot });
    assert.strictEqual(result.classification, 'stale_context');
    assert.strictEqual(result.detail, 'context lines in src/target.js exist but shifted by ~2 lines');
  });
});

test('malformed_hunk is unchanged for a diff with no file sections', () => {
  const result = classifyPatchFailure({ rawDiff: 'not a diff', blockedReason: '', repoRoot: os.tmpdir() });
  assert.strictEqual(result.classification, 'malformed_hunk');
  assert.strictEqual(result.detail, 'patch has no parseable file sections -- the diff format is corrupted');
});

test('missing_file names a single absent patch target', () => {
  const diff = [
    'diff --git a/src/gone.js b/src/gone.js',
    '--- a/src/gone.js',
    '+++ b/src/gone.js',
    '@@ -1,1 +1,1 @@',
    ' one',
    '-two',
    '+three',
    '',
  ].join('\n');
  withRepo({}, (repoRoot) => {
    const result = classifyPatchFailure({ rawDiff: diff, blockedReason: '', repoRoot });
    assert.strictEqual(result.classification, 'missing_file');
    assert.strictEqual(result.detail, 'patch references src/gone.js which does not exist in the repo');
  });
});

test('missing_file skips a present file and names the later absent file', () => {
  const diff = [
    'diff --git a/src/present.js b/src/present.js',
    '--- a/src/present.js',
    '+++ b/src/present.js',
    '@@ -1,1 +1,1 @@',
    ' one',
    'diff --git a/src/gone-second.js b/src/gone-second.js',
    '--- a/src/gone-second.js',
    '+++ b/src/gone-second.js',
    '@@ -1,1 +1,1 @@',
    ' one',
    '',
  ].join('\n');
  withRepo({ 'src/present.js': 'one\n' }, (repoRoot) => {
    const result = classifyPatchFailure({ rawDiff: diff, blockedReason: '', repoRoot });
    assert.strictEqual(result.classification, 'missing_file');
    assert.strictEqual(result.detail, 'patch references src/gone-second.js which does not exist in the repo');
  });
});

test('a file the patch creates is not reported as missing', () => {
  const diff = [
    'diff --git a/src/new.js b/src/new.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/new.js',
    '@@ -0,0 +1,1 @@',
    '+export const x = 1;',
    '',
  ].join('\n');
  withRepo({}, (repoRoot) => {
    const result = classifyPatchFailure({ rawDiff: diff, blockedReason: '', repoRoot });
    assert.notStrictEqual(result.classification, 'missing_file', result.detail);
  });
});

test('a null rawDiff is malformed_hunk, not a throw', () => {
  const result = classifyPatchFailure({ rawDiff: null, blockedReason: '', repoRoot: os.tmpdir() });
  assert.strictEqual(result.classification, 'malformed_hunk');
  assert.strictEqual(result.detail, 'patch has no parseable file sections -- the diff format is corrupted');
});

test('conflicting_edit on line 1 reports a detail ending in :1', () => {
  const diff = [
    'diff --git a/src/target.js b/src/target.js',
    '--- a/src/target.js',
    '+++ b/src/target.js',
    '@@ -1,2 +1,2 @@',
    ' alpha',
    '-gamma',
    '+delta',
    ' beta',
    '',
  ].join('\n');
  withRepo({ 'src/target.js': '+changed by another task\ntwo\nthree\n' }, (repoRoot) => {
    const result = classifyPatchFailure({ rawDiff: diff, blockedReason: '', repoRoot });
    assert.strictEqual(result.classification, 'conflicting_edit');
    assert.ok(result.detail.endsWith('src/target.js:1'), result.detail);
  });
});
