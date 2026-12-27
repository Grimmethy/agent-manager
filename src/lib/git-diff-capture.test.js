'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { captureWorktreeDiff } = require('./git-diff-capture.js');

const LINE_COUNT = 45000;
const LAST_MARKER = `line ${LINE_COUNT - 1} `;

let tmpRoot;
let savedHome;
let savedGitConfigGlobal;
let repo;

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: process.env, maxBuffer: 1 << 30 });
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'git-diff-capture-test-'));
  savedHome = process.env.HOME;
  savedGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.HOME = tmpRoot;
  const emptyGlobal = path.join(tmpRoot, 'gitconfig-empty');
  fs.writeFileSync(emptyGlobal, '');
  process.env.GIT_CONFIG_GLOBAL = emptyGlobal;

  repo = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repo);
  git(['init', '-q'], repo);
  git(['config', 'user.email', 'test@example.invalid'], repo);
  git(['config', 'user.name', 'Test'], repo);
  git(['config', 'commit.gpgsign', 'false'], repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(['add', 'base.txt'], repo);
  git(['commit', '-q', '-m', 'base'], repo);

  const lines = [];
  for (let i = 0; i < LINE_COUNT; i++) {
    lines.push(`line ${i} ${'x'.repeat(60)}`);
  }
  fs.writeFileSync(path.join(repo, 'base.txt'), lines.join('\n') + '\n');
});

after(() => {
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  if (savedGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = savedGitConfigGlobal;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('captureWorktreeDiff', () => {
  it('returns the full text of a ~3 MB diff without ENOBUFS', () => {
    const outFile = path.join(tmpRoot, 'large.diff');
    const diff = captureWorktreeDiff({ worktree: repo, revArgs: [], outFile, timeoutMs: 60000 });
    const expected = git(['diff'], repo);
    assert.ok(diff.length > 3000000, `expected a diff over 3 MB, got ${diff.length} chars`);
    assert.ok(diff.includes(LAST_MARKER), 'diff should contain the last line marker');
    assert.strictEqual(diff, expected);
  });

  it('removes outFile after a successful capture', () => {
    const outFile = path.join(tmpRoot, 'success.diff');
    captureWorktreeDiff({ worktree: repo, revArgs: [], outFile, timeoutMs: 60000 });
    assert.strictEqual(fs.existsSync(outFile), false);
  });

  it('throws with git stderr for a nonexistent worktree and removes outFile', () => {
    const outFile = path.join(tmpRoot, 'failure.diff');
    const missing = path.join(tmpRoot, 'does-not-exist');
    assert.throws(
      () => captureWorktreeDiff({ worktree: missing, revArgs: [], outFile, timeoutMs: 60000 }),
      /fatal/
    );
    assert.strictEqual(fs.existsSync(outFile), false);
  });

  it('rejects a missing, non-finite or non-positive timeoutMs before running git', () => {
    for (const timeoutMs of [undefined, NaN, Infinity, 0, -5]) {
      const outFile = path.join(tmpRoot, `invalid-timeout-${String(timeoutMs)}.diff`);
      assert.throws(
        () => captureWorktreeDiff({ worktree: repo, revArgs: [], outFile, timeoutMs }),
        /timeoutMs must be a positive number/
      );
      assert.strictEqual(fs.existsSync(outFile), false);
    }
  });
});
