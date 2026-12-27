'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { acquireLock, releaseLock } = require('./dispatch-claim');

function freshDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-lock-'));
}

function setAgeSeconds(lockPath, ageSeconds) {
  const t = (Date.now() - ageSeconds * 1000) / 1000;
  fs.utimesSync(lockPath, t, t);
}

test('a held, fresh lock throws DISPATCH_LOCK_BUSY with the unchanged message', () => {
  const dir = freshDir();
  const lockPath = path.join(dir, 'dispatch-queue.lock');
  fs.writeFileSync(lockPath, '');
  assert.throws(() => acquireLock(lockPath), (err) => {
    assert.strictEqual(err.code, 'DISPATCH_LOCK_BUSY');
    assert.strictEqual(err.message, `dispatch queue lock busy: ${lockPath}`);
    return true;
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a held lock older than 60 s is taken over on the single retry', () => {
  const dir = freshDir();
  const lockPath = path.join(dir, 'dispatch-queue.lock');
  fs.writeFileSync(lockPath, '');
  const old = (Date.now() - 120 * 1000) / 1000;
  fs.utimesSync(lockPath, old, old);
  const fd = acquireLock(lockPath);
  assert.strictEqual(typeof fd, 'number');
  releaseLock(fd, lockPath);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a busy lock is left on disk when acquireLock throws', () => {
  const dir = freshDir();
  try {
    const lockPath = path.join(dir, 'dispatch-queue.lock');
    fs.writeFileSync(lockPath, '');
    assert.throws(() => acquireLock(lockPath), { code: 'DISPATCH_LOCK_BUSY' });
    assert.strictEqual(fs.existsSync(lockPath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock 30 s old is not taken over and stays on disk', () => {
  const dir = freshDir();
  try {
    const lockPath = path.join(dir, 'dispatch-queue.lock');
    fs.writeFileSync(lockPath, '');
    setAgeSeconds(lockPath, 30);
    assert.throws(() => acquireLock(lockPath), { code: 'DISPATCH_LOCK_BUSY' });
    assert.strictEqual(fs.existsSync(lockPath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a taken-over lock is replaced by a fresh lock file', () => {
  const dir = freshDir();
  try {
    const lockPath = path.join(dir, 'dispatch-queue.lock');
    fs.writeFileSync(lockPath, '');
    setAgeSeconds(lockPath, 120);
    const fd = acquireLock(lockPath);
    try {
      assert.strictEqual(fs.fstatSync(fd).isFile(), true);
      assert.ok(Date.now() - fs.statSync(lockPath).mtimeMs < 60 * 1000,
        'lock file on disk should be younger than 60 s after takeover');
    } finally {
      releaseLock(fd, lockPath);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('releaseLock closes the fd and removes the lock file', () => {
  const dir = freshDir();
  try {
    const lockPath = path.join(dir, 'dispatch-queue.lock');
    const fd = acquireLock(lockPath);
    releaseLock(fd, lockPath);
    assert.strictEqual(fs.existsSync(lockPath), false);
    assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('releaseLock does not throw when the lock file is already gone', () => {
  const dir = freshDir();
  try {
    const lockPath = path.join(dir, 'dispatch-queue.lock');
    const fd = acquireLock(lockPath);
    fs.unlinkSync(lockPath);
    assert.doesNotThrow(() => releaseLock(fd, lockPath));
    assert.strictEqual(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
