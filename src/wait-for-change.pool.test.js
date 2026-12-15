'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { waitForChange, poolWatchSet } = require('./wait-for-change.js');

// A fake fs.watch: records each directory's listener so the test can fire events into it.
function fakeWatch(listeners) {
  return (dir, _opts, listener) => {
    listeners.set(dir, listener);
    return { close() {}, on() {} };
  };
}

function fixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfc-pool-'));
  const home = path.join(tmp, 'home', 'queue');
  const pool = path.join(tmp, 'pool');
  fs.mkdirSync(path.join(home, 'pending'), { recursive: true });
  fs.mkdirSync(path.join(pool, 'queue', 'pending'), { recursive: true });
  return { home, pool, poolPending: path.join(pool, 'queue', 'pending'), homePending: path.join(home, 'pending') };
}

test('a rename in a pool queue/pending dir marks that project dirty and resolves event', async () => {
  const fx = fixture();
  const { dirs, dirToProject } = poolWatchSet(fx.home, ['pending'], () => [fx.pool]);
  const listeners = new Map();
  const marked = [];
  const pending = waitForChange({
    dirs, dirToProject, timeoutMs: 5000, debounceMs: 10,
    watch: fakeWatch(listeners), exists: () => true,
    markDirty: (p) => marked.push(p),
  });
  listeners.get(fx.poolPending)('rename', 'task.json');
  const result = await pending;
  assert.deepEqual(result, { reason: 'event', dir: fx.poolPending });
  assert.deepEqual(marked, [fx.pool]);
});

test('a rename in the home queue does not mark any pool project dirty', async () => {
  const fx = fixture();
  const { dirs, dirToProject } = poolWatchSet(fx.home, ['pending'], () => [fx.pool]);
  const listeners = new Map();
  const marked = [];
  const pending = waitForChange({
    dirs, dirToProject, timeoutMs: 5000, debounceMs: 10,
    watch: fakeWatch(listeners), exists: () => true,
    markDirty: (p) => marked.push(p),
  });
  listeners.get(fx.homePending)('rename', 'task.json');
  const result = await pending;
  assert.deepEqual(result, { reason: 'event', dir: fx.homePending });
  assert.deepEqual(marked, []);
});

test('a markDirty failure is reported and the wait still resolves event', async () => {
  const fx = fixture();
  const { dirs, dirToProject } = poolWatchSet(fx.home, ['pending'], () => [fx.pool]);
  const listeners = new Map();
  const pending = waitForChange({
    dirs, dirToProject, timeoutMs: 5000, debounceMs: 10,
    watch: fakeWatch(listeners), exists: () => true,
    markDirty: () => { throw new Error('index unavailable'); },
  });
  listeners.get(fx.poolPending)('rename', 'task.json');
  const result = await pending;
  assert.deepEqual(result, { reason: 'event', dir: fx.poolPending });
});

test('an empty pool-projects list gives the home-only watch set', () => {
  const fx = fixture();
  const { dirs, dirToProject } = poolWatchSet(fx.home, ['pending'], () => []);
  assert.deepEqual(dirs, [fx.homePending]);
  assert.equal(dirToProject.size, 0);
});
