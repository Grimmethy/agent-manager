'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { acquireLock } = require('../src/single-instance-lock.js');

let dir;
let lockPath;

test.beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sil-'));
  lockPath = path.join(dir, 'reviewer.lock');
});

test.afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

test('no lock file: acquires and the file names the current pid', () => {
  const r = acquireLock(lockPath);
  assert.equal(r.acquired, true);
  assert.equal(Number(fs.readFileSync(lockPath, 'utf8').trim()), process.pid);
});

test('live holder refuses and leaves the lock file unchanged', () => {
  fs.writeFileSync(lockPath, String(process.pid) + '\n');
  const before = fs.readFileSync(lockPath, 'utf8');
  const r = acquireLock(lockPath);
  assert.equal(r.acquired, false);
  assert.equal(r.holderPid, process.pid);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), before);
});

test('stale lock naming a dead pid is taken over', () => {
  const child = spawnSync(process.execPath, ['-e', '']);
  const deadPid = child.pid;
  fs.writeFileSync(lockPath, String(deadPid) + '\n');
  const r = acquireLock(lockPath);
  assert.equal(r.acquired, true);
  assert.equal(Number(fs.readFileSync(lockPath, 'utf8').trim()), process.pid);
});

test('unparseable lock content is treated as stale and taken over', () => {
  fs.writeFileSync(lockPath, 'garbage\n');
  const r = acquireLock(lockPath);
  assert.equal(r.acquired, true);
  assert.equal(Number(fs.readFileSync(lockPath, 'utf8').trim()), process.pid);
});

test('no temp files are left behind after acquire and refusal', () => {
  acquireLock(lockPath);
  acquireLock(lockPath);
  const leftovers = fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});
