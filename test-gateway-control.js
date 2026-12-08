'use strict';
// Unit tests for src/gateway-control.js (node:test). Each test gets its own mkdtemp directory for the systemd user dir and passes an injected run stub,
// so no real systemctl runs. No timers, no waiting. LANE is deliberately absent from src/lane-gateway-map.js, so port matching is what is exercised.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const gw = require('./src/gateway-control.js');

const LANE = 'worker-testgpu';
const UNIT = 'cloud-providers-gw7.service';

function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-control-unit-'));
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function envFor(root) {
  return { HOME: root, AGENT_MANAGER_SYSTEMD_USER_DIR: path.join(root, 'units') };
}

function writeUnit(root, name, port) {
  const dir = path.join(root, 'units');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=${port}\n`);
}

function laneAt(url) {
  return { id: LANE, ollamaUrl: url };
}

// Fake run: records each argv. opts.throwOn names a verb that throws; opts.active is the is-active output.
function fakeRun(opts = {}) {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    const verb = args[0];
    if (opts.throwOn === verb) throw new Error(opts.errMsg || 'boom');
    if (verb === 'is-active') return opts.active === undefined ? 'inactive\n' : opts.active;
    return '';
  };
  return { run, calls };
}

// gatewayUnitFor

test('gatewayUnitFor: returns the unit whose CLOUD_PROVIDERS_PORT matches the lane port, ignoring other units and non-gateway files', () => withRoot((root) => {
  writeUnit(root, 'cloud-providers-gw5.service', 8105);
  writeUnit(root, UNIT, 8107);
  writeUnit(root, 'cloud-providers-gw8.service', 8108);
  writeUnit(root, 'other.service', 8107);
  assert.equal(gw.gatewayUnitFor(laneAt('http://127.0.0.1:8107'), envFor(root)), UNIT);
}));

test('gatewayUnitFor: returns null when no unit file carries the lane port', () => withRoot((root) => {
  writeUnit(root, 'cloud-providers-gw5.service', 8105);
  writeUnit(root, UNIT, 8107);
  assert.equal(gw.gatewayUnitFor(laneAt('http://127.0.0.1:8199'), envFor(root)), null);
}));

test('gatewayUnitFor: a matching port in a non-gateway file (other.service) is ignored and returns null', () => withRoot((root) => {
  writeUnit(root, 'other.service', 8107);
  assert.equal(gw.gatewayUnitFor(laneAt('http://127.0.0.1:8107'), envFor(root)), null);
}));

test('gatewayUnitFor: returns null when the lane URL has no port', () => withRoot((root) => {
  writeUnit(root, UNIT, 8107);
  assert.equal(gw.gatewayUnitFor(laneAt('http://127.0.0.1'), envFor(root)), null);
}));

test('gatewayUnitFor: returns null when the unit directory does not exist', () => withRoot((root) => {
  assert.equal(gw.gatewayUnitFor(laneAt('http://127.0.0.1:8107'), envFor(root)), null);
}));

// isGatewayActive

test('isGatewayActive: runs is-active on the unit and returns true for active output', () => {
  const { run, calls } = fakeRun({ active: 'active\n' });
  assert.equal(gw.isGatewayActive(UNIT, { run }), true);
  assert.deepEqual(calls, [['is-active', UNIT]]);
});

test('isGatewayActive: returns false for inactive output', () => {
  const { run, calls } = fakeRun({ active: 'inactive\n' });
  assert.equal(gw.isGatewayActive(UNIT, { run }), false);
  assert.deepEqual(calls, [['is-active', UNIT]]);
});

test('isGatewayActive: returns false when the run call throws', () => {
  const { run } = fakeRun({ throwOn: 'is-active' });
  assert.equal(gw.isGatewayActive(UNIT, { run }), false);
});

// startGateway

test('startGateway: runs start then is-active and returns ok:true when the unit becomes active', () => {
  const { run, calls } = fakeRun({ active: 'active\n' });
  const res = gw.startGateway(UNIT, { run });
  assert.deepEqual(calls, [['start', UNIT], ['is-active', UNIT]]);
  assert.deepEqual(res, { ok: true, active: true });
});

test('startGateway: returns ok:false with did not become active when the unit is still inactive', () => {
  const { run, calls } = fakeRun({ active: 'inactive\n' });
  const res = gw.startGateway(UNIT, { run });
  assert.deepEqual(calls, [['start', UNIT], ['is-active', UNIT]]);
  assert.equal(res.ok, false);
  assert.equal(res.active, false);
  assert.ok(res.error.includes('did not become active'));
});

test('startGateway: returns ok:false when start throws, without throwing itself', () => {
  const { run, calls } = fakeRun({ throwOn: 'start', errMsg: 'start failed' });
  const res = gw.startGateway(UNIT, { run });
  assert.deepEqual(calls, [['start', UNIT], ['is-active', UNIT]]);
  assert.equal(res.ok, false);
  assert.ok(res.error.includes('start failed'));
});

// stopGateway

test('stopGateway: runs stop then is-active and returns ok:true when the unit is inactive afterwards', () => {
  const { run, calls } = fakeRun({ active: 'inactive\n' });
  const res = gw.stopGateway(UNIT, { run });
  assert.deepEqual(calls, [['stop', UNIT], ['is-active', UNIT]]);
  assert.deepEqual(res, { ok: true, active: false });
});

test('stopGateway: returns ok:false with still active when the unit remains active', () => {
  const { run, calls } = fakeRun({ active: 'active\n' });
  const res = gw.stopGateway(UNIT, { run });
  assert.deepEqual(calls, [['stop', UNIT], ['is-active', UNIT]]);
  assert.equal(res.ok, false);
  assert.ok(res.error.includes('still active after stop'));
});

test('stopGateway: returns ok:false when stop throws, without throwing itself', () => {
  const { run } = fakeRun({ throwOn: 'stop', errMsg: 'stop failed' });
  const res = gw.stopGateway(UNIT, { run });
  assert.equal(res.ok, false);
  assert.ok(res.error.includes('stop failed'));
});
