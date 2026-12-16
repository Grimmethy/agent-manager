'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pl = require('../src/pinned-lane.js');
const hook = require('../src/task-state-hook.js');
const gw = require('../src/gateway-control.js');

// A minimal world: a temp dir holding the pins dir (also the logs dir) and a
// pipeline queue. The fake gateway records its calls so we never touch real
// systemd.
function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-off-'));
  const d = (...p) => path.join(root, ...p);
  fs.mkdirSync(d('queue', 'pending'), { recursive: true });
  fs.mkdirSync(d('queue', 'drafting', 'worker-x'), { recursive: true });
  const env = {
    HOME: '/nonexistent',
    AGENT_MANAGER_PINNED_LANES_DIR: d('pins'),
  };
  const task = (id, extra = {}) => {
    const p = d('queue', 'pending', `${id}.json`);
    fs.writeFileSync(p, JSON.stringify({ id, title: id, history: [], ...extra }));
    return p;
  };
  const readTask = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
  return { root, d, env, queueDir: d('queue'), task, readTask };
}

// A fake gateway that never starts/stops anything real.
function fakeGateway() {
  const calls = [];
  return {
    calls,
    gatewayUnitFor() { return 'fake-gw.service'; },
    isGatewayActive() { return false; },
    startGateway(u, opts) { calls.push(['start', u]); return { ok: true }; },
    stopGateway(u, opts) { calls.push(['stop', u]); return { ok: true }; },
  };
}

test('appendLog creates the file and readLogs returns what was appended', () => {
  const w = world();
  const r1 = hook.appendLog({ task: 'a', lane: 'worker-x', 'on-at': 'T1' }, w.env);
  const r2 = hook.appendLog({ task: 'b', lane: 'worker-x', 'on-at': 'T2' }, w.env);
  assert.equal(r1.length, 1);
  assert.equal(r2.length, 2);
  assert.deepEqual(hook.readLogs(w.env), [
    { task: 'a', lane: 'worker-x', 'on-at': 'T1' },
    { task: 'b', lane: 'worker-x', 'on-at': 'T2' },
  ]);
});

test('readLogs returns [] when the file does not exist', () => {
  const w = world();
  assert.deepEqual(hook.readLogs(w.env), []);
});

test('onTaskLeftLane appends a row with task, lane, on-at, off-at', () => {
  const w = world();
  const pin = {
    taskId: 't1', laneId: 'worker-x', pinnedAt: '2026-01-01T00:00:00.000Z',
    queueDir: w.queueDir, unit: 'fake-gw.service',
  };
  const settled = { settled: true, gatewayStopped: true };
  const row = hook.onTaskLeftLane(pin, settled, { env: w.env, now: '2026-06-01T00:00:00.000Z' });
  assert.equal(row.task, 't1');
  assert.equal(row.lane, 'worker-x');
  assert.equal(row['on-at'], '2026-01-01T00:00:00.000Z');
  assert.equal(row['off-at'], '2026-06-01T00:00:00.000Z');
  assert.equal(row.settled, true);
  assert.equal(row.gatewayStopped, true);
  assert.equal(row.tokens, undefined, 'no meter configured -> tokens omitted');
  const logs = hook.readLogs(w.env);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].task, 't1');
});

test('onTaskLeftLane omits tokens when the meter is absent', () => {
  const w = world();
  const pin = { taskId: 't2', laneId: 'worker-x', pinnedAt: 'T0', queueDir: w.queueDir };
  const meterRead = () => undefined;
  const row = hook.onTaskLeftLane(pin, { settled: true }, { env: w.env, meterRead, now: 'T1' });
  assert.equal(row.tokens, undefined);
});

test('onTaskLeftLane includes tokens as null when the meter is present but unreadable', () => {
  const w = world();
  const pin = { taskId: 't3', laneId: 'worker-x', pinnedAt: 'T0', queueDir: w.queueDir };
  const meterRead = () => null;
  const row = hook.onTaskLeftLane(pin, { settled: true }, { env: w.env, meterRead, now: 'T1' });
  assert.equal(row.tokens, null);
});

test('onTaskLeftLane forwards meter readings when the meter is reachable', () => {
  const w = world();
  const pin = { taskId: 't4', laneId: 'worker-x', pinnedAt: 'T0', queueDir: w.queueDir };
  const meterRead = () => ({ used: 10, limit: 100 });
  const row = hook.onTaskLeftLane(pin, { settled: true }, { env: w.env, meterRead, now: 'T1' });
  assert.deepEqual(row.tokens, { used: 10, limit: 100 });
});

test('settlePin invokes onSettled when the task has left', () => {
  const w = world();
  const g = fakeGateway();
  // Pin first: we need a pin record. Use a direct write to skip the real
  // gateway/lane setup.
  const pin = {
    taskId: 't5', laneId: 'worker-x', pinnedAt: '2026-01-01T00:00:00.000Z',
    queueDir: w.queueDir, unit: 'fake-gw.service', gatewayStartedByPin: true,
  };
  fs.mkdirSync(w.d('pins'), { recursive: true });
  fs.writeFileSync(path.join(w.d('pins'), 'worker-x.json'), JSON.stringify(pin));
  const called = [];
  pl.settlePin(pin, { env: w.env, gateway: g, onSettled: (p, r) => called.push([p.taskId, r.settled]) });
  assert.deepEqual(called, [['t5', true]]);
});

test('settlePin does NOT invoke onSettled while the task is still waiting', () => {
  const w = world();
  const g = fakeGateway();
  const pin = {
    taskId: 't6', laneId: 'worker-x', pinnedAt: 'T0',
    queueDir: w.queueDir, unit: 'fake-gw.service', gatewayStartedByPin: true,
  };
  // The task is still in pending/ with pinnedWorker set -> position is 'waiting'.
  w.task('t6', { pinnedWorker: 'worker-x' });
  const called = [];
  pl.settlePin(pin, { env: w.env, gateway: g, onSettled: (p, r) => called.push([p.taskId, r.settled]) });
  assert.equal(called.length, 0, 'hook not called while task still waits');
});
