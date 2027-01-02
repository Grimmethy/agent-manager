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
const OLD_MS = MIN_AGE_MS + 60_000;

// A fresh temp folder under the OS temp dir, removed after the test. The guard keeps every case away from real repos.
function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  assert.ok(dir.startsWith(os.tmpdir()), 'temp folder must be under the OS temp dir');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A fake .git tree, not a real repo.
function fakeRepo(t) {
  const repo = tmpDir(t, 'clr-');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  return repo;
}

// Writes .git/index.lock with the given content and an mtime ageMs in the past.
function writeLock(repo, content, ageMs) {
  const p = path.join(repo, '.git', 'index.lock');
  fs.writeFileSync(p, content);
  const secs = (Date.now() - ageMs) / 1000;
  fs.utimesSync(p, secs, secs);
  return p;
}

// Fake /proc where pid 4242 holds an fd that points at lockTarget.
function fakeProcHolding(t, lockTarget) {
  const root = tmpDir(t, 'clr-proc-');
  fs.mkdirSync(path.join(root, '4242', 'fd'), { recursive: true });
  fs.symlinkSync(lockTarget, path.join(root, '4242', 'fd', '3'));
  fs.mkdirSync(path.join(root, 'self'));
  return root;
}

// The lock path as the kernel reports it in /proc fd links (realpath of the folder).
function realLockPath(lockPath) {
  return path.join(fs.realpathSync(path.dirname(lockPath)), 'index.lock');
}

test('a stale lock with no holder is found, archived under a new name, and never deleted', (t) => {
  const repo = fakeRepo(t);
  const lock = writeLock(repo, 'abc\n', OLD_MS);
  const procRoot = tmpDir(t, 'clr-proc-');   // empty: no process holds anything
  const dismissals = [];
  const found = findStaleLock(repo, { minAgeMs: MIN_AGE_MS, procRoot, onDismiss: (r) => dismissals.push(r) });
  assert.equal(found, lock);
  assert.deepEqual(dismissals, []);
  const archived = archiveStaleLock(found);
  assert.equal(path.dirname(archived), path.join(repo, '.git'));
  assert.ok(path.basename(archived).startsWith('index.lock.stale-'));
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.readFileSync(archived, 'utf8'), 'abc\n');

  // Archiving again to an existing name is refused, and the new lock stays in place.
  const second = writeLock(repo, 'def\n', OLD_MS);
  const stamp = Number(path.basename(archived).slice('index.lock.stale-'.length));
  const realNow = Date.now;
  Date.now = () => stamp;
  try {
    assert.throws(() => archiveStaleLock(second), /already exists/);
  } finally {
    Date.now = realNow;
  }
  assert.equal(fs.readFileSync(second, 'utf8'), 'def\n');
});

test('a lock held by a live process (fake /proc fd) is left alone, with the held dismissal recorded', (t) => {
  const repo = fakeRepo(t);
  const lock = writeLock(repo, '', OLD_MS);
  const procRoot = fakeProcHolding(t, realLockPath(lock));
  const dismissals = [];
  assert.equal(findStaleLock(repo, { minAgeMs: MIN_AGE_MS, procRoot, onDismiss: (r) => dismissals.push(r) }), null);
  assert.deepEqual(dismissals, ['held']);
  assert.equal(fs.existsSync(lock), true);
});

test('on Linux, a lock this process has open is seen as held through the real /proc', { skip: fs.existsSync('/proc/self/fd') ? false : 'no /proc/self/fd on this platform' }, (t) => {
  const repo = fakeRepo(t);
  const lock = writeLock(repo, '', OLD_MS);
  const dismissals = [];
  const fd = fs.openSync(lock, 'r');
  try {
    assert.equal(findStaleLock(repo, { minAgeMs: MIN_AGE_MS, onDismiss: (r) => dismissals.push(r) }), null);
  } finally {
    fs.closeSync(fd);
  }
  assert.deepEqual(dismissals, ['held']);
  assert.equal(fs.existsSync(lock), true);
});

test('a lock younger than minAgeMs is left alone even when a holder is shown; the same lock is found with minAgeMs 0', (t) => {
  const repo = fakeRepo(t);
  const lock = writeLock(repo, '', 1000);
  const dismissals = [];
  const holding = fakeProcHolding(t, realLockPath(lock));
  assert.equal(findStaleLock(repo, { minAgeMs: MIN_AGE_MS, procRoot: holding, onDismiss: (r) => dismissals.push(r) }), null);
  assert.deepEqual(dismissals, ['too-young']);
  assert.equal(fs.existsSync(lock), true);
  const empty = tmpDir(t, 'clr-proc-');
  assert.equal(findStaleLock(repo, { minAgeMs: 0, procRoot: empty }), lock);
});

test('with /proc unreadable and no fuser on PATH, the lock is not moved and holder-unknown is recorded', (t) => {
  const repo = fakeRepo(t);
  const lock = writeLock(repo, '', OLD_MS);
  const emptyBin = tmpDir(t, 'clr-bin-');
  const savedPath = process.env.PATH;
  t.after(() => { process.env.PATH = savedPath; });
  process.env.PATH = emptyBin;
  const missingProc = path.join(tmpDir(t, 'clr-nop-'), 'no-proc');
  const dismissals = [];
  assert.equal(findStaleLock(repo, { minAgeMs: MIN_AGE_MS, procRoot: missingProc, onDismiss: (r) => dismissals.push(r) }), null);
  assert.deepEqual(dismissals, ['holder-unknown']);
  assert.equal(fs.existsSync(lock), true);
});

function git(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  Object.assign(env, { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' });
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// A real repo on main. A is the first commit; B changes a.txt and adds c.txt; origin/main points at B. HEAD ends on B.
function gitRepo(t) {
  const repo = tmpDir(t, 'clr-git-');
  git(repo, ['init', '-q']);
  git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a1\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['commit', '-q', '-m', 'A']);
  const A = git(repo, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a2\n');
  fs.writeFileSync(path.join(repo, 'c.txt'), 'c\n');
  git(repo, ['add', 'a.txt', 'c.txt']);
  git(repo, ['commit', '-q', '-m', 'B']);
  const B = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', B]);
  return { repo, A, B };
}

test('detectHalfApplied: true when the index holds exactly what origin/main changes over an ancestor HEAD', (t) => {
  const { repo, A } = gitRepo(t);
  git(repo, ['reset', '-q', '--soft', A]);   // HEAD back to A, index still holds B
  assert.equal(detectHalfApplied(repo, 'main'), true);
});

test('detectHalfApplied: false when nothing is staged', (t) => {
  const { repo, A } = gitRepo(t);
  git(repo, ['reset', '-q', '--mixed', A]);  // HEAD and index both at A
  assert.equal(detectHalfApplied(repo, 'main'), false);
});

test('detectHalfApplied: false when the staged set differs from what origin changes', (t) => {
  const { repo, A } = gitRepo(t);
  git(repo, ['reset', '-q', '--soft', A]);
  fs.writeFileSync(path.join(repo, 'd.txt'), 'd\n');
  git(repo, ['add', 'd.txt']);
  assert.equal(detectHalfApplied(repo, 'main'), false);
});

test('detectHalfApplied: false when origin has diverged from HEAD', (t) => {
  const { repo, A, B } = gitRepo(t);
  git(repo, ['reset', '-q', '--hard', A]);
  fs.writeFileSync(path.join(repo, 'e.txt'), 'e\n');
  git(repo, ['add', 'e.txt']);
  git(repo, ['commit', '-q', '-m', 'E']);   // HEAD is now E, a sibling of B
  git(repo, ['read-tree', B]);              // index holds B: staged set equals the changed set, so only the divergence can make it false
  assert.equal(detectHalfApplied(repo, 'main'), false);
});
