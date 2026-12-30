'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { precheckPatch } = require('./verification-patch-precheck.js');

// Helper: create a real git repo under os.tmpdir() with a committed file.
// Returns { worktree, commitHash }.
function createGitRepo(baseContent, fileName = 'test.txt') {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'vpp-test-'));
  execFileSync('git', ['init'], { cwd: worktree, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: worktree, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: worktree, stdio: 'pipe' });
  fs.writeFileSync(path.join(worktree, fileName), baseContent);
  execFileSync('git', ['add', fileName], { cwd: worktree, stdio: 'pipe' });
  const commitOutput = execFileSync('git', ['commit', '-m', 'base'], { cwd: worktree, encoding: 'utf8', stdio: 'pipe' });
  const commitHash = commitOutput.trim().split(/\s+/)[2];
  return { worktree, commitHash };
}

// Helper: generate a proper git diff between two content strings.
// Uses a temp git repo so the diff includes index lines with blob hashes.
// Blob hashes are content-addressed, so they match across repos if content is identical.
function generateDiff(oldContent, newContent, fileName = 'test.txt') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpp-diff-'));
  execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'd@d.com'], { cwd: tmpDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'D'], { cwd: tmpDir, stdio: 'pipe' });

  // Commit old version
  fs.writeFileSync(path.join(tmpDir, fileName), oldContent);
  execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'old'], { cwd: tmpDir, stdio: 'pipe' });

  // Commit new version
  fs.writeFileSync(path.join(tmpDir, fileName), newContent);
  execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'new'], { cwd: tmpDir, stdio: 'pipe' });

  // Get diff between the two commits (includes index lines with blob hashes)
  const diffOutput = execFileSync('git', ['diff', 'HEAD~1..HEAD', '--no-color'], {
    cwd: tmpDir,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  fs.rmSync(tmpDir, { recursive: true, force: true });
  return diffOutput;
}

test('empty diff returns patch-empty and never calls the check', () => {
  let calls = 0;
  const r = precheckPatch({ diff: '   \n', worktree: '/tmp/wt', deps: { check: () => { calls += 1; return { ok: true }; } } });
  assert.equal(r.kind, 'patch-empty');
  assert.equal(calls, 0);
});

test('a diff that fails the apply check returns patch-apply-failed', () => {
  const r = precheckPatch({ diff: 'diff --git a/x b/x', worktree: '/tmp/wt', deps: { check: () => ({ ok: false, reason: 'patch does not apply' }) } });
  assert.equal(r.kind, 'patch-apply-failed');
  assert.match(r.detail, /patch does not apply/);
});

test('a valid diff returns ok', () => {
  const r = precheckPatch({ diff: 'diff --git a/x b/x', worktree: '/tmp/wt', deps: { check: () => ({ ok: true }) } });
  assert.equal(r.kind, 'ok');
});

test('--3way fallback: diff against older revision applies cleanly via 3-way', () => {
  // Set up: commit base content, then drift the file. The diff goes from base to a new version.
  // --check will fail (context mismatch with drifted file), but --3way should succeed
  // because the base blob is in the object store.
  const baseContent = 'line1\nline2\nline3\n';
  const driftedContent = 'line1\nline2-modified\nline3\n';
  const newContent = 'line1\nline2\nline3-changed\n';

  const { worktree } = createGitRepo(baseContent);

  // Drift the worktree (simulate someone else editing)
  fs.writeFileSync(path.join(worktree, 'test.txt'), driftedContent);
  // Update the index to match the worktree so --3way doesn't complain about index mismatch
  execFileSync('git', ['add', 'test.txt'], { cwd: worktree, stdio: 'pipe' });

  // Generate a diff from the original base to newContent
  const diff = generateDiff(baseContent, newContent);

  const r = precheckPatch({ diff, worktree });
  assert.equal(r.kind, 'ok', `expected ok but got: ${r.detail}`);
});

test('--3way fallback: drifted worktree where 3-way strategy succeeds', () => {
  // Drift is in a different section so --3way can merge without conflict.
  const baseContent = 'header\nline2\nline3\nfooter\n';
  const driftedContent = 'header\nline2\nline3\nfooter-modified\n';
  const newContent = 'header\nline2-changed\nline3\nfooter\n';

  const { worktree } = createGitRepo(baseContent);

  // Drift the footer (different section from the hunk we're applying)
  fs.writeFileSync(path.join(worktree, 'test.txt'), driftedContent);
  execFileSync('git', ['add', 'test.txt'], { cwd: worktree, stdio: 'pipe' });

  const diff = generateDiff(baseContent, newContent);

  const r = precheckPatch({ diff, worktree });
  assert.equal(r.kind, 'ok', `expected ok but got: ${r.detail}`);
});

test('un-applyable diff: all strategies fail, conflictDetail names file and hunk', () => {
  // Create a repo with a committed file.
  const baseContent = 'line1\nline2\nline3\n';
  const { worktree } = createGitRepo(baseContent);

  // Generate a diff that references context lines that don't exist in the worktree
  // AND the "old" blob was never committed (so --3way can't find it).
  const fakeOldContent = 'line99\nline2\nline3\n';
  const newContent = 'line99-changed\nline2\nline3\n';
  const diff = generateDiff(fakeOldContent, newContent);

  const r = precheckPatch({ diff, worktree });
  assert.equal(r.kind, 'patch-apply-failed');
  assert.ok(r.conflictDetail, 'expected conflictDetail array');
  assert.ok(Array.isArray(r.conflictDetail));
  assert.ok(r.conflictDetail.length > 0, 'expected at least one conflict entry');
  const entry = r.conflictDetail[0];
  assert.ok(entry.filePath, 'expected filePath in conflict entry');
  assert.ok(typeof entry.hunkStartLine === 'number', 'expected hunkStartLine to be a number');
});

test('clean diff against current base applies without blocked signature', () => {
  const baseContent = 'hello\nworld\n';
  const { worktree } = createGitRepo(baseContent);

  // A diff that applies cleanly to the current state
  const newContent = 'hello\nearth\n';
  const diff = generateDiff(baseContent, newContent);

  const r = precheckPatch({ diff, worktree });
  assert.equal(r.kind, 'ok');
  assert.doesNotMatch(r.detail, /does not apply/);
});
