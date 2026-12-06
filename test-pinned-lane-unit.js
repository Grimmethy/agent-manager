'use strict';

// Run from the repo root: node test-pinned-lane-unit.js
// Unit tests for src/pinned-lane.js: pinTaskToLane refusals and order, taskPosition, settlePin.
// The gateway is a stub passed as opts.gateway, so no systemd unit is started. Each test has its own temp world.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pl = require('./src/pinned-lane.js');
const { isSwitchedOff } = require('./src/worker-switch.js');

const LANE = 'worker-pintest';
const UNIT = 'cloud-providers-gw99.service';

function world(gatewayOverrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-unit-'));
  const d = (...p) => path.join(root, ...p);
  fs.mkdirSync(d('switch'), { recursive: true });
  fs.mkdirSync(d('pins'), { recursive: true });
  fs.mkdirSync(d('queue', 'pending'), { recursive: true });
  fs.mkdirSync(d('queue', 'drafting', LANE), { recursive: true });
  fs.writeFileSync(d('lanes.json'), JSON.stringify([
    { gpu: 'pintest', ollamaUrl: 'http://127.0.0.1:7999', model: 'claude-haiku-5-5', provider: 'cloud' },
  ]));
  const env = {
    HOME: '/nonexistent-home',
    AGENT_MANAGER_LANES_PATH: d('lanes.json'),
    AGENT_MANAGER_LOCAL_GPU: '3090',
    AGENT_MANAGER_DISABLED_WORKERS_DIR: d('switch'),
    AGENT_MANAGER_PINNED_LANES_DIR: d('pins'),
  };
  fs.writeFileSync(path.join(d('switch'), LANE), '{}\n'); // the cloud lane starts OFF
  const task = (id, extra = {}) => {
    const file = d('queue', 'pending', `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ id, title: id, history: [], ...extra }));
    return file;
  };
  const log = [];
  const gateway = {
    gatewayUnitFor: () => UNIT,
    isGatewayActive: () => false,
    // records: the unit, whether the pin record already exists, and whether the lane is still off at start time
    startGateway: (unit) => {
      log.push(['start', unit, fs.existsSync(d('pins', `${LANE}.json`)), isSwitchedOff(LANE, env)]);
      return { ok: true, active: true };
    },
    stopGateway: (unit) => { log.push(['stop', unit]); return { ok: true, active: false }; },
    ...gatewayOverrides,
  };
  return {
    root, d, env, log, gateway, task,
    queueDir: d('queue'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

const pinOpts = (w, extra = {}) => ({ queueDir: w.queueDir, env: w.env, gateway: w.gateway, ...extra });
const readTask = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('pinTaskToLane writes the pin record and stamps the task before it switches the lane on', () => {
  const w = world();
  try {
    const file = w.task('t-ok');
    const pin = pl.pinTaskToLane('t-ok', LANE, pinOpts(w));
    assert.equal(pin.state, 'waiting');
    assert.equal(pin.unit, UNIT);
    assert.equal(pin.gatewayStartedByPin, true);
    // at gateway start: the record existed and the lane was still off
    assert.deepEqual(w.log[0], ['start', UNIT, true, true]);
    assert.equal(readTask(file).pinnedWorker, LANE, 'task stamped');
    assert.equal(isSwitchedOff(LANE, w.env), false, 'lane switched on last');
  } finally { w.cleanup(); }
});

test('pinTaskToLane refuses a host lane, which is not a cloud lane', () => {
  const w = world();
  try {
    w.task('t-host');
    assert.throws(() => pl.pinTaskToLane('t-host', 'worker-3090', pinOpts(w)), /not a cloud lane/);
  } finally { w.cleanup(); }
});

test('pinTaskToLane refuses a lane that is already on', () => {
  const w = world();
  try {
    w.task('t-on');
    fs.rmSync(path.join(w.d('switch'), LANE));
    assert.throws(() => pl.pinTaskToLane('t-on', LANE, pinOpts(w)), /already on/);
  } finally { w.cleanup(); }
});

test('pinTaskToLane refuses a second pin on the same lane', () => {
  const w = world();
  try {
    w.task('t-second');
    fs.writeFileSync(path.join(w.d('pins'), `${LANE}.json`), JSON.stringify({ taskId: 'other', laneId: LANE }));
    assert.throws(() => pl.pinTaskToLane('t-second', LANE, pinOpts(w)), /already has a pinned task/);
  } finally { w.cleanup(); }
});

test('pinTaskToLane refuses a task that is not in queue/pending', () => {
  const w = world();
  try {
    assert.throws(() => pl.pinTaskToLane('t-nope', LANE, pinOpts(w)), /not in queue.pending/);
  } finally { w.cleanup(); }
});

test('pinTaskToLane refuses a task already stamped for another lane', () => {
  const w = world();
  try {
    w.task('t-other', { pinnedWorker: 'worker-other' });
    assert.throws(() => pl.pinTaskToLane('t-other', LANE, pinOpts(w)), /already pinned to worker-other/);
  } finally { w.cleanup(); }
});

test('pinTaskToLane refuses when no gateway unit serves the lane and changes nothing', () => {
  const w = world({ gatewayUnitFor: () => null });
  try {
    const file = w.task('t-nounit');
    assert.throws(() => pl.pinTaskToLane('t-nounit', LANE, pinOpts(w)), /no cloud-providers gateway unit serves/);
    assert.equal(fs.existsSync(path.join(w.d('pins'), `${LANE}.json`)), false, 'no pin record');
    assert.equal(readTask(file).pinnedWorker, undefined, 'task not stamped');
    assert.equal(isSwitchedOff(LANE, w.env), true, 'lane stays off');
  } finally { w.cleanup(); }
});

test('pinTaskToLane keeps the lane off and settles the pin when the gateway does not start', () => {
  const w = world({ startGateway: (unit) => { w.log.push(['start', unit]); return { ok: false, active: false, error: 'refused' }; } });
  try {
    const file = w.task('t-fail');
    assert.throws(() => pl.pinTaskToLane('t-fail', LANE, pinOpts(w)), /did not start/);
    assert.equal(isSwitchedOff(LANE, w.env), true, 'lane stays off');
    assert.equal(fs.existsSync(path.join(w.d('pins'), `${LANE}.json`)), false, 'pin record removed');
    assert.deepEqual(w.log.at(-1), ['stop', UNIT], 'gateway stop attempted');
    assert.equal(readTask(file).pinnedWorker, undefined, 'task not stamped');
  } finally { w.cleanup(); }
});

test('taskPosition is waiting while stamped in pending, working in drafting, and left otherwise', () => {
  const w = world();
  try {
    const pin = { taskId: 't-p', laneId: LANE, queueDir: w.queueDir, unit: UNIT, gatewayStartedByPin: true };
    const file = w.task('t-p', { pinnedWorker: LANE });
    assert.equal(pl.taskPosition(pin), 'waiting');
    fs.rmSync(file);
    fs.writeFileSync(path.join(w.d('queue', 'drafting', LANE), 't-p.json'), '{}');
    assert.equal(pl.taskPosition(pin), 'working');
    fs.rmSync(path.join(w.d('queue', 'drafting', LANE), 't-p.json'));
    assert.equal(pl.taskPosition(pin), 'left');
  } finally { w.cleanup(); }
});

test('settlePin does nothing while the pinned task still waits for the lane', () => {
  const w = world();
  try {
    w.task('t-wait');
    const pin = pl.pinTaskToLane('t-wait', LANE, pinOpts(w));
    const r = pl.settlePin(pin, { env: w.env, gateway: w.gateway });
    assert.equal(r.settled, false);
    assert.equal(r.position, 'waiting');
    assert.equal(isSwitchedOff(LANE, w.env), false, 'lane stays on while waiting');
  } finally { w.cleanup(); }
});

test('settlePin switches the lane off, stops the gateway and removes the record once the task has left', () => {
  const w = world();
  try {
    const file = w.task('t-left');
    const pin = pl.pinTaskToLane('t-left', LANE, pinOpts(w));
    fs.rmSync(file); // the task left the lane (for example, it moved to review)
    const r = pl.settlePin(pin, { env: w.env, gateway: w.gateway });
    assert.equal(r.settled, true);
    assert.equal(r.laneOff, true);
    assert.equal(r.gatewayStopped, true);
    assert.equal(isSwitchedOff(LANE, w.env), true, 'lane off again');
    assert.deepEqual(w.log.at(-1), ['stop', UNIT]);
    assert.equal(fs.existsSync(path.join(w.d('pins'), `${LANE}.json`)), false, 'record removed');
  } finally { w.cleanup(); }
});
