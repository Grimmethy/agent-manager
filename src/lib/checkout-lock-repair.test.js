'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { findStaleLock, archiveStaleLock, detectHalfApplied } = require('./checkout-lock-repair.js');

const MIN_AGE_MS = 5 * 60_000;
const NO_PROC = fs.existsSync('/proc/self/fd') ? false : 'no /proc/self/fd on this platform';

// A fake .git tree in a fresh temp dir; removed after the test.
function fakeRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'clr-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  return repo;
}

function writeLock(repo, content, ageMs) {
  const p = path.join(repo, '.git', 'index.lock');
  fs.writeFileSync(p, content);
  const secs = (Date.now() - ageMs) / 1000;
  fs.utimesSync(p, secs, secs);
  return p;
}

// A real git repo with one commit on master, in a fresh temp dir; removed after the test.
function gitRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'clr-git-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, stdio: 'pipe' });
  git(['init', '-q']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base');
  git(['add', 'README.md']);
  git(['commit', '-q', '-m', 'base']);
  return { repo, git };
}

test('a stale lock with no holder is archived by rename and its content is kept', (t) => {
  const repo = fakeRepo(t);
  const lock = writeLock(repo, 'stale bytes', 10 * 60_000);
  assert.equal(findStaleLock(repo, { minAgeMs: MIN_AGE_MS }), lock);
  const archived = archiveStaleLock(lock);
  assert.equal(path.dirname(archived), path.dirname(lock));
  assert.ok(path.basename(archived).startsWith('index.lock.stale-'));
  assert.equal(fs.existsSync(lock), false, 'the original lock is gone');
  assert.equal(fs.readFileSync(archived, 'utf8'), 'stale bytes');
});

test('a lock held by a live process is left alone', { skip: NO_PROC }, (t) => {
  const repo = fakeRepo(t);
  const lock = writeLock(repo, 'held bytes', 10 * 60_000);
  const fd = fs.openSync(lock, 'r');   // this process holds the lock open
  try {
    assert.equal(findStaleLock(repo, { minAgeMs: MIN_AGE_MS }), null);
    assert.equal(fs.existsSync(lock), true);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'held bytes');
  } finally {
    fs.closeSync(fd);
  }
});

test('a lock younger than minAgeMs is left alone', (t) => {
  const repo = fakeRepo(t);
  const lock = writeLock(repo, 'young bytes', 60_000);
  assert.equal(findStaleLock(repo, { minAgeMs: MIN_AGE_MS }), null);
  assert.equal(fs.existsSync(lock), true);
});

test('archiveStaleLock refuses to overwrite an existing archive', (t) => {
  t.mock.method(Date, 'now', () => 1700000000000);
  const repo = fakeRepo(t);
  const lock = writeLock(repo, 'new lock', 10 * 60_000);
  const existing = path.join(repo, '.git', 'index.lock.stale-1700000000000');
  fs.writeFileSync(existing, 'older archive');
  assert.throws(() => archiveStaleLock(lock), /already exists/);
  assert.equal(fs.readFileSync(existing, 'utf8'), 'older archive');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'new lock');
});

test('detectHalfApplied is true when the staged paths are what origin/<branch> changes over HEAD', (t) => {
  const { repo, git } = gitRepo(t);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'new');
  git(['add', 'a.txt']);
  git(['commit', '-q', '-m', 'add a']);
  git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  git(['reset', '-q', '--mixed', 'HEAD~1']);   // HEAD back to base; a.txt stays in the worktree, unstaged
  git(['add', 'a.txt']);                       // the index now holds origin's change
  assert.equal(detectHalfApplied(repo, 'main'), true);
});

test('detectHalfApplied is false when origin/<branch> does not exist', (t) => {
  const { repo } = gitRepo(t);
  assert.equal(detectHalfApplied(repo, 'main'), false);
});
