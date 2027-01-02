'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitForDrains } = require('../src/forge-drain-wait.js');

const LIMIT_MS = 300000;

// Fake io: liveness comes from a Set the test controls; watchDir records its callback
// and returns a closer spy. Nothing reads /proc or real pids.
function makeIo(alive) {
  const io = {
    alive,
    closes: 0,
    watchCb: null,
    processAlive: (pid) => io.alive.has(pid),
    watchDir: (dir, cb) => {
      io.watchCb = cb;
      return () => { io.closes += 1; };
    },
  };
  return io;
}

function makePidDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-drain-wait-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePid(dir, name, pid) {
  fs.writeFileSync(path.join(dir, `drain-${name}.pid`), String(pid));
}

function removePid(dir, name) {
  fs.rmSync(path.join(dir, `drain-${name}.pid`), { force: true });
}

test('the set empties and the wait resolves done', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dir = makePidDir(t);
  writePid(dir, 'a', 101);
  writePid(dir, 'b', 102);
  const io = makeIo(new Set([101, 102]));
  const p = waitForDrains(io, { pidDir: dir, timeoutMs: LIMIT_MS });
  io.alive.delete(101);
  io.alive.delete(102);
  removePid(dir, 'a');
  removePid(dir, 'b');
  io.watchCb();
  const res = await p;
  assert.strictEqual(res.done, true);
  assert.deepStrictEqual(res.stillRunning, []);
  assert.strictEqual(io.closes, 1);
});

test('a program alive past the limit is named in the timeout result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dir = makePidDir(t);
  writePid(dir, 'slow', 201);
  const io = makeIo(new Set([201]));
  const p = waitForDrains(io, { pidDir: dir, timeoutMs: LIMIT_MS });
  t.mock.timers.tick(LIMIT_MS);
  const res = await p;
  assert.strictEqual(res.done, false);
  assert.deepStrictEqual(res.stillRunning, ['slow']);
  assert.ok(res.lines.some((l) => l.includes('still running: slow')));
  assert.strictEqual(io.closes, 1);
});

test('each change in the set emits one progress line naming the still-running programs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dir = makePidDir(t);
  writePid(dir, 'a', 301);
  writePid(dir, 'b', 302);
  const io = makeIo(new Set([301, 302]));
  const progress = [];
  const p = waitForDrains(io, { pidDir: dir, timeoutMs: LIMIT_MS, onProgress: (l) => progress.push(l) });
  assert.strictEqual(progress.length, 1);
  assert.ok(progress[0].includes('a (pid 301') && progress[0].includes('b (pid 302'));

  t.mock.timers.tick(5000);
  io.watchCb();  // no change: no new line
  assert.strictEqual(progress.length, 1);

  io.alive.delete(301);
  removePid(dir, 'a');
  io.watchCb();  // a exited: one line naming only b with elapsed time
  assert.strictEqual(progress.length, 2);
  assert.ok(progress[1].includes('b (pid 302, 5s elapsed)'));
  assert.ok(!progress[1].includes('a (pid 301'));

  io.alive.delete(302);
  removePid(dir, 'b');
  io.watchCb();
  const res = await p;
  assert.strictEqual(res.done, true);
  assert.strictEqual(progress.length, 3);
});

test('the watcher is closed when watchDir throws and the error rejects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dir = makePidDir(t);
  const io = makeIo(new Set());
  io.watchDir = () => { throw new Error('watch failed'); };
  await assert.rejects(waitForDrains(io, { pidDir: dir, timeoutMs: LIMIT_MS }), /watch failed/);
});

test('the watcher is closed when processAlive throws', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dir = makePidDir(t);
  writePid(dir, 'a', 401);
  const io = makeIo(new Set());
  io.processAlive = () => { throw new Error('probe failed'); };
  await assert.rejects(waitForDrains(io, { pidDir: dir, timeoutMs: LIMIT_MS }), /probe failed/);
  assert.strictEqual(io.closes, 1);
});

test('an unreadable pid folder rejects instead of reporting done', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dir = makePidDir(t);
  const io = makeIo(new Set());
  const missing = path.join(dir, 'no-such-folder');
  await assert.rejects(waitForDrains(io, { pidDir: missing, timeoutMs: LIMIT_MS }));
  assert.strictEqual(io.closes, 1);
});

test('a garbled pidfile is skipped as stale with a visible line', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dir = makePidDir(t);
  fs.writeFileSync(path.join(dir, 'drain-bad.pid'), 'not-a-pid');
  const io = makeIo(new Set());
  const res = await waitForDrains(io, { pidDir: dir, timeoutMs: LIMIT_MS });
  assert.strictEqual(res.done, true);
  assert.ok(res.lines.some((l) => l.includes('garbled drain pidfile bad')));
  assert.strictEqual(io.closes, 1);
});
