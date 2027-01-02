'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { acquire, release } = require('../src/queue-watchdog-lock.js');

function tempLock() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-lock-'));
  return { dir, lockPath: path.join(dir, 'queue-watchdog.lock') };
}

function deadPid() {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

test('fresh acquire writes the current pid', () => {
  const { dir, lockPath } = tempLock();
  try {
    assert.deepStrictEqual(acquire(lockPath), { acquired: true });
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), String(process.pid));
    release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock whose recorded pid is dead is taken over', () => {
  const { dir, lockPath } = tempLock();
  try {
    fs.writeFileSync(lockPath, String(deadPid()));
    assert.deepStrictEqual(acquire(lockPath), { acquired: true });
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), String(process.pid));
    release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a live foreign pid returns acquired false with the holder', () => {
  const { dir, lockPath } = tempLock();
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    fs.writeFileSync(lockPath, String(child.pid));
    assert.deepStrictEqual(acquire(lockPath), { acquired: false, holder: child.pid });
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), String(child.pid));
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('release removes the lock only when this process holds it', () => {
  const { dir, lockPath } = tempLock();
  try {
    assert.deepStrictEqual(acquire(lockPath), { acquired: true });
    release();
    assert.strictEqual(fs.existsSync(lockPath), false);

    assert.deepStrictEqual(acquire(lockPath), { acquired: true });
    const other = String(deadPid());
    fs.writeFileSync(lockPath, other);
    release();
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), other);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
