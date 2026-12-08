'use strict';
// Unit tests for src/pinned-lane.js (node:test). Every test points AGENT_MANAGER_PINNED_LANES_DIR and the other state dirs at its own mkdtemp directory
// and passes env explicitly. No timers, no waits, no model call; the Ollama client module is never required. Gateway calls go through an injected stub.
// cloudLane, readJson and writeJsonAtomic are not exported, so they are exercised through pinTaskToLane, readPin and writePinnedRecord.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const pl = require('./src/pinned-lane.js');
const { isSwitchedOff } = require('./src/worker-switch.js');

const LANE = 'worker-testgpu';

function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-lane-unit-'));
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function envFor(root) {
  return {
    HOME: root,
    AGENT_MANAGER_PINNED_LANES_DIR: path.join(root, 'pins'),
    AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(root, 'disabled-workers'),
    AGENT_MANAGER_LOCAL_GPU: 'testgpu',
  };
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj));
}

function queueIn(root) {
  const q = path.join(root, 'queue');
  fs.mkdirSync(q, { recursive: true });
  return q;
}

function stubGateway() {
  const calls = { stop: 0 };
  return { calls, stopGateway() { calls.stop++; return { ok: true }; } };
}

// pinsDir

test('pinsDir: default under HOME when the override is absent or blank', () => withRoot((root) => {
  const expected = path.join(root, '.local', 'state', 'agent-manager', 'pinned-lanes');
  assert.equal(pl.pinsDir({ HOME: root }), expected);
  assert.equal(pl.pinsDir({ HOME: root, AGENT_MANAGER_PINNED_LANES_DIR: '   ' }), expected);
}));

test('pinsDir: the env override wins and is trimmed', () => withRoot((root) => {
  const dir = path.join(root, 'override');
  assert.equal(pl.pinsDir({ HOME: root, AGENT_MANAGER_PINNED_LANES_DIR: `  ${dir}  ` }), dir);
}));

// taskPosition

test('taskPosition: waiting when pending is stamped for the lane', () => withRoot((root) => {
  const q = queueIn(root);
  writeJson(path.join(q, 'pending', 'T1.json'), { id: 'T1', pinnedWorker: LANE });
  assert.equal(pl.taskPosition({ taskId: 'T1', laneId: LANE, queueDir: q }), 'waiting');
}));

test('taskPosition: a pending stamp for another lane is not waiting', () => withRoot((root) => {
  const q = queueIn(root);
  writeJson(path.join(q, 'pending', 'T1.json'), { id: 'T1', pinnedWorker: 'worker-other' });
  assert.equal(pl.taskPosition({ taskId: 'T1', laneId: LANE, queueDir: q }), 'left');
}));

test('taskPosition: waiting when review is stamped for the lane', () => withRoot((root) => {
  const q = queueIn(root);
  writeJson(path.join(q, 'review', 'T1.json'), { id: 'T1', pinnedWorker: LANE });
  assert.equal(pl.taskPosition({ taskId: 'T1', laneId: LANE, queueDir: q }), 'waiting');
}));

test('taskPosition: working when the task file is in drafting/<lane>/', () => withRoot((root) => {
  const q = queueIn(root);
  writeJson(path.join(q, 'drafting', LANE, 'T1.json'), { id: 'T1' });
  assert.equal(pl.taskPosition({ taskId: 'T1', laneId: LANE, queueDir: q }), 'working');
}));

test('taskPosition: left when the task is in no state dir', () => withRoot((root) => {
  const q = queueIn(root);
  assert.equal(pl.taskPosition({ taskId: 'T1', laneId: LANE, queueDir: q }), 'left');
}));

// cloudLane (exercised through pinTaskToLane, which runs cloudLane before any write)

function pinAttempt(root, laneId) {
  const q = queueIn(root);
  writeJson(path.join(q, 'pending', 'T1.json'), { id: 'T1' });
  return () => pl.pinTaskToLane('T1', laneId, { queueDir: q, env: envFor(root), gateway: stubGateway() });
}

test('cloudLane: a bad worker lane id is refused before anything is written', () => withRoot((root) => {
  assert.throws(pinAttempt(root, 'worker-'), (e) => e.message.includes('is not a worker lane id'));
  assert.throws(pinAttempt(root, 'Worker-1'), (e) => e.message.includes('is not a worker lane id'));
  assert.throws(pinAttempt(root, 'cloud'), (e) => e.message.includes('is not a worker lane id'));
  assert.equal(fs.existsSync(path.join(root, 'pins')), false);
}));

test('cloudLane: an unknown lane is refused', () => withRoot((root) => {
  assert.throws(pinAttempt(root, 'worker-nosuch'), (e) => e.message.includes('unknown lane'));
}));

test('cloudLane: a non-cloud lane (the host lane, no provider) is refused with the ollama fallback named', () => withRoot((root) => {
  assert.throws(pinAttempt(root, LANE), (e) => e.message.includes('is not a cloud lane') && e.message.includes('provider ollama'));
}));

// readJson (exercised through readPin)

test('readJson: bad JSON and a missing file both read as null', () => withRoot((root) => {
  const env = envFor(root);
  writeJson(path.join(root, 'pins', `${LANE}.json`), '{not json');
  assert.equal(pl.readPin(LANE, env), null);
  assert.equal(pl.readPin('worker-missing', env), null);
}));

// writeJsonAtomic (exercised through writePinnedRecord)

test('writeJsonAtomic: round trip keeps the record, ends with a newline, leaves no tmp file', () => withRoot((root) => {
  const q = queueIn(root);
  const file = path.join(q, 'pending', 'T1.json');
  writeJson(file, { id: 'T1', title: 'keep me', nested: { a: [1, 2] }, history: [] });
  pl.writePinnedRecord('T1', LANE, { queueDir: q });
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(raw.endsWith('\n'));
  const back = JSON.parse(raw);
  assert.equal(back.pinnedWorker, LANE);
  assert.equal(back.title, 'keep me');
  assert.deepEqual(back.nested, { a: [1, 2] });
  assert.deepEqual(fs.readdirSync(path.join(q, 'pending')), ['T1.json']);
  pl.writePinnedRecord('T1', null, { queueDir: q });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pinnedWorker, undefined);
}));

// settlePin

test('settlePin: a waiting pin is left alone and its record kept', () => withRoot((root) => {
  const env = envFor(root);
  const q = queueIn(root);
  writeJson(path.join(q, 'pending', 'T1.json'), { id: 'T1', pinnedWorker: LANE });
  const pin = { taskId: 'T1', laneId: LANE, queueDir: q, unit: 'gw-unit', gatewayStartedByPin: true, wasOnBeforePin: false };
  writeJson(path.join(root, 'pins', `${LANE}.json`), pin);
  const gw = stubGateway();
  const res = pl.settlePin(pin, { env, gateway: gw });
  assert.equal(res.settled, false);
  assert.equal(res.position, 'waiting');
  assert.equal(gw.calls.stop, 0);
  assert.equal(fs.existsSync(path.join(root, 'pins', `${LANE}.json`)), true);
}));

test('settlePin: a pin whose lane was already on is cleared without switching the lane off', () => withRoot((root) => {
  const env = envFor(root);
  const q = queueIn(root);
  const pin = { taskId: 'T1', laneId: LANE, queueDir: q, unit: 'gw-unit', gatewayStartedByPin: true, wasOnBeforePin: true };
  writeJson(path.join(root, 'pins', `${LANE}.json`), pin);
  const gw = stubGateway();
  const res = pl.settlePin(pin, { env, gateway: gw });
  assert.equal(res.settled, true);
  assert.equal(res.laneOff, false);
  assert.equal(res.gatewayStopped, false);
  assert.equal(gw.calls.stop, 0);
  assert.equal(fs.existsSync(path.join(root, 'pins', `${LANE}.json`)), false);
}));

test('settlePin: a finished pin switches the lane off, stops only a gateway it started, and removes the record', () => withRoot((root) => {
  const env = envFor(root);
  const q = queueIn(root);
  const pin = { taskId: 'T1', laneId: LANE, queueDir: q, unit: 'gw-unit', gatewayStartedByPin: false, wasOnBeforePin: false };
  writeJson(path.join(root, 'pins', `${LANE}.json`), pin);
  const gw = stubGateway();
  const res = pl.settlePin(pin, { env, gateway: gw });
  assert.equal(res.settled, true);
  assert.equal(res.laneOff, true);
  assert.equal(res.gatewayStopped, true);
  assert.equal(gw.calls.stop, 0, 'a gateway this pin did not start is not stopped');
  assert.equal(isSwitchedOff(LANE, env), true);
  assert.equal(fs.existsSync(path.join(root, 'pins', `${LANE}.json`)), false);
}));

// unpin / unpinLane

test('unpin: a task with no stamp is a no-op', () => withRoot((root) => {
  const q = queueIn(root);
  writeJson(path.join(q, 'pending', 'T1.json'), { id: 'T1' });
  assert.deepEqual(pl.unpin('T1', undefined, { queueDir: q, env: envFor(root) }), { cleared: 'none' });
}));

test('unpin: a stale stamp (lane holds no pin) is stripped and recorded in the lane history', () => withRoot((root) => {
  const q = queueIn(root);
  const file = path.join(q, 'pending', 'T1.json');
  writeJson(file, { id: 'T1', pinnedWorker: LANE });
  const instancesDir = path.join(root, 'instances');
  const out = pl.unpin('T1', undefined, { queueDir: q, env: envFor(root), instancesDir });
  assert.ok(out.cleared.includes('stale record stamp'));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pinnedWorker, undefined);
  const events = JSON.parse(fs.readFileSync(path.join(instancesDir, LANE, 'history.json'), 'utf8'));
  assert.equal(events.length, 1);
  assert.equal(events[0].stage, 'unpinned');
}));

test('unpinLane: no pin throws; with a pin on a left task it clears the stamp and removes the pin record', () => withRoot((root) => {
  const env = envFor(root);
  assert.throws(() => pl.unpinLane(LANE, { env }), (e) => e.message.includes('has no pinned task'));
  const q = queueIn(root);
  const taskFile = path.join(q, 'pending', 'T1.json');
  writeJson(taskFile, { id: 'T1', pinnedWorker: LANE });
  const pin = { taskId: 'T1', laneId: LANE, queueDir: q, unit: 'gw-unit', gatewayStartedByPin: true, wasOnBeforePin: true };
  writeJson(path.join(root, 'pins', `${LANE}.json`), pin);
  const res = pl.unpinLane(LANE, { env });
  assert.equal(res.settled, true);
  assert.equal(fs.existsSync(path.join(root, 'pins', `${LANE}.json`)), false);
  assert.equal(JSON.parse(fs.readFileSync(taskFile, 'utf8')).pinnedWorker, undefined);
}));
