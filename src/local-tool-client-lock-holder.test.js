'use strict';

// Holder diagnostics for the single-flight lock (2026-12-20): a waiter whose timeout
// expires must name who holds the flock, and a released lock must not leave a stale record.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const sfl = require('./single-flight-lock.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sfl-holder-'));
}

async function withTimeoutSecs(secs, fn) {
  const old = process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS;
  process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS = String(secs);
  try {
    return await fn();
  } finally {
    if (old === undefined) delete process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS;
    else process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS = old;
  }
}

// Hold the real flock from a separate process, so this process cannot re-grant it. Resolves with the child once it
// has printed that it holds the lock (a fixed sleep before the test went on was a race when the machine is loaded).
async function holdFlockInChild(lp) {
  const child = spawn('flock', ['-x', lp, '-c', 'echo held; sleep 8'], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((res, rej) => {
    child.stdout.once('data', () => res());
    child.once('exit', () => rej(new Error('the lock holder exited before it held the lock')));
  });
  return child;
}

test('waiter on a live-held lock reports the holder pid, class and phase', async () => {
  const dir = tmpDir();
  const key = 'test-live-holder';
  const lp = sfl.lockFilePath(dir, key);
  const child = await holdFlockInChild(lp);
  try {
    fs.writeFileSync(`${lp}.holder`, JSON.stringify({
      pid: child.pid, cls: 'draft', phase: 'tool-turn', model: 'test-model:1', acquiredAt: new Date().toISOString(),
    }));
    await withTimeoutSecs(1, () =>
      assert.rejects(sfl.withLock(dir, async () => 'ran', key), (e) => {
        assert.match(e.message, /single-flight lock acquisition timed out/);
        assert.ok(e.message.includes(`held by pid ${child.pid}`), e.message);
        assert.match(e.message, /draft\/tool-turn/);
        assert.match(e.message, /test-model:1\) for \d+s/, 'the reason names the model and how long it has been held');
        return true;
      }));
  } finally {
    child.kill('SIGKILL');
  }
});

test('stale holder: a dead-pid record is named as gone, not as a live holder', async () => {
  const dir = tmpDir();
  const key = 'test-stale-holder';
  const lp = sfl.lockFilePath(dir, key);
  const child = await holdFlockInChild(lp);
  try {
    const deadPid = spawnSync('true').pid; // a pid that has already exited
    fs.writeFileSync(`${lp}.holder`, JSON.stringify({
      pid: deadPid, cls: 'draft', phase: 'tool-turn', model: null, acquiredAt: new Date().toISOString(),
    }));
    await withTimeoutSecs(1, () =>
      assert.rejects(sfl.withLock(dir, async () => 'ran', key), (e) => {
        assert.ok(e.message.includes(`holder pid ${deadPid} is gone`), e.message);
        return true;
      }));
  } finally {
    child.kill('SIGKILL');
  }
});

test('missing release: a throwing fn still releases the lock and clears the holder record', async () => {
  const dir = tmpDir();
  const key = 'test-throw-release';
  const lp = sfl.lockFilePath(dir, key);
  await assert.rejects(
    sfl.withLock(dir, async () => { throw new Error('boom'); }, key, { holder: { cls: 'draft', phase: 'tool-turn' } }),
    /boom/,
  );
  assert.equal(fs.existsSync(`${lp}.holder`), false, 'holder record must be cleared after release');
  const again = await sfl.withLock(dir, async () => 'ok', key);
  assert.equal(again, 'ok');
});
