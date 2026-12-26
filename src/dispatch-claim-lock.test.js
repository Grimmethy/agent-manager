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
