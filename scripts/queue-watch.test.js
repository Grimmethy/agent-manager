'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { startQueueWatch } = require('./queue-watch');
const { cacheIdFor, cacheFileFor } = require('../src/queue-cache');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-watch-'));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-watch-cache-'));
  process.env.AGENT_MANAGER_QUEUE_CACHE_DIR = cacheDir;
  const pending = path.join(root, 'queue', 'pending');
  fs.mkdirSync(pending, { recursive: true });
  return { root, pending, cacheDir, doorbell: path.join(cacheDir, 'doorbell-' + cacheIdFor(pending)) };
}

async function waitFor(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

test('create rings the doorbell named by the cache id', async () => {
  const s = setup();
  assert.equal(path.basename(cacheFileFor(s.pending)), cacheIdFor(s.pending) + '.json');
  const h = startQueueWatch(s.root, { debounceMs: 50, revalidateMs: 60000 });
  try {
    fs.writeFileSync(path.join(s.pending, 'a.json'), '{}');
    assert.ok(await waitFor(() => fs.existsSync(s.doorbell)), 'doorbell not touched');
  } finally {
    h.stop();
  }
});

test('burst of creates rings once', async () => {
  const s = setup();
  let refreshes = 0;
  let rings = 0;
  const h = startQueueWatch(s.root, {
    debounceMs: 250,
    revalidateMs: 60000,
    onRefresh: () => { refreshes += 1; },
    onDoorbell: () => { rings += 1; },
  });
  try {
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(s.pending, `t${i}.json`), '{}');
    assert.ok(await waitFor(() => rings >= 1), 'no ring');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(rings, 1);
    assert.equal(refreshes, 1);
  } finally {
    h.stop();
  }
});

test('delete rings the doorbell', async () => {
  const s = setup();
  const file = path.join(s.pending, 'd.json');
  fs.writeFileSync(file, '{}');
  let rings = 0;
  const h = startQueueWatch(s.root, { debounceMs: 50, revalidateMs: 60000, onDoorbell: () => { rings += 1; } });
  try {
    fs.unlinkSync(file);
    assert.ok(await waitFor(() => rings >= 1), 'no ring after delete');
  } finally {
    h.stop();
  }
});

test('periodic revalidation catches an in-place edit', async () => {
  const s = setup();
  const file = path.join(s.pending, 'e.json');
  fs.writeFileSync(file, JSON.stringify({ id: 'e', status: 'pending' }));
  const noWatch = () => ({ on() {}, close() {} });
  const h = startQueueWatch(s.root, { watch: noWatch, debounceMs: 50, revalidateMs: 50 });
  try {
    fs.writeFileSync(file, JSON.stringify({ id: 'e', status: 'edited-in-place-longer' }));
    const cacheFile = cacheFileFor(s.pending);
    const seen = await waitFor(() => {
      try {
        const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        return !!c.files['e.json'] && c.files['e.json'].task.status === 'edited-in-place-longer';
      } catch (_) {
        return false;
      }
    });
    assert.ok(seen, 'revalidation did not pick up the in-place edit');
  } finally {
    h.stop();
  }
});

// A fake fs.watch: captures the change callback and the error handler so a test can drive events itself.
function fakeWatch(hooks) {
  return (dir, cb) => {
    hooks.cb = cb;
    const w = {
      on(ev, fn) { if (ev === 'error') hooks.onError = fn; },
      close() { hooks.closed = true; },
    };
    return w;
  };
}

test('a burst of changes in the debounce window rings and refreshes once; a later change does it again', async () => {
  const s = setup();
  const hooks = {};
  let refreshes = 0;
  let rings = 0;
  const h = startQueueWatch(s.root, {
    watch: fakeWatch(hooks),
    debounceMs: 80,
    revalidateMs: 60000,
    onRefresh: () => { refreshes += 1; },
    onDoorbell: () => { rings += 1; },
  });
  try {
    for (let i = 0; i < 6; i++) hooks.cb('change', `t${i}.json`);
    assert.ok(await waitFor(() => rings >= 1), 'no ring after burst');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(rings, 1, 'burst rang more than once');
    assert.equal(refreshes, 1, 'burst refreshed more than once');

    hooks.cb('change', 'later.json');
    assert.ok(await waitFor(() => rings >= 2), 'no ring for a change after the window');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(refreshes, 2, 'later change did not produce a second refresh');
    assert.equal(rings, 2);
  } finally {
    h.stop();
  }
});

test('periodic revalidation runs every revalidateMs until stop(), then never again', async () => {
  const s = setup();
  const hooks = {};
  let refreshes = 0;
  const h = startQueueWatch(s.root, {
    watch: fakeWatch(hooks),
    debounceMs: 50,
    revalidateMs: 40,
    onRefresh: () => { refreshes += 1; },
  });
  assert.ok(await waitFor(() => refreshes >= 2), 'revalidation did not run periodically');
  h.stop();
  const atStop = refreshes;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(refreshes, atStop, 'revalidation ran after stop()');
});

test('a watcher error calls onFatal, closes the watcher, and later changes do nothing', async () => {
  const s = setup();
  const hooks = {};
  let refreshes = 0;
  let fatalErr = null;
  const h = startQueueWatch(s.root, {
    watch: fakeWatch(hooks),
    debounceMs: 50,
    revalidateMs: 60000,
    onRefresh: () => { refreshes += 1; },
    onFatal: (e) => { fatalErr = e; },
  });
  const boom = new Error('watch died');
  const origErr = console.error;
  console.error = () => {};
  try { hooks.onError(boom); } finally { console.error = origErr; }
  assert.equal(fatalErr, boom, 'onFatal not called with the watcher error');
  assert.ok(hooks.closed, 'watcher not closed after a fatal error');
  hooks.cb('change', 'after-fatal.json');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(refreshes, 0, 'a change after fatal still refreshed');
  h.stop();
});

test('after stop() a change event neither refreshes nor rings', async () => {
  const s = setup();
  const hooks = {};
  let refreshes = 0;
  let rings = 0;
  const h = startQueueWatch(s.root, {
    watch: fakeWatch(hooks),
    debounceMs: 50,
    revalidateMs: 60000,
    onRefresh: () => { refreshes += 1; },
    onDoorbell: () => { rings += 1; },
  });
  h.stop();
  hooks.cb('change', 'after-stop.json');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(refreshes, 0, 'refresh fired after stop()');
  assert.equal(rings, 0, 'doorbell rang after stop()');
  assert.ok(!fs.existsSync(s.doorbell), 'doorbell file written after stop()');
});

test('SIGTERM exits cleanly with code 0', async () => {
  const s = setup();
  const child = spawn(process.execPath, [path.join(__dirname, 'queue-watch.js'), s.root], {
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.resume();
  assert.ok(await waitFor(() => out.includes('queue-watch ready')), 'child never reported ready');
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  child.kill('SIGTERM');
  assert.equal(await exited, 0);
});
