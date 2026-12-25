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
