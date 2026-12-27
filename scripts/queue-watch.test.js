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
