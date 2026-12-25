'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Run: node --test src/gateway-control.test.js
// Tests for src/gateway-control.js: gatewayUnitFor, isGatewayActive, startGateway, stopGateway.
// Tests for src/lane-gateway-map.js: the mapping includes worker-cloud -> cloud-providers-gw1.service.
// Tests for the pin flow: no 'no cloud-providers gateway unit serves worker-cloud' error when the unit is mapped.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const gw = require('./gateway-control.js');
const { LANE_GATEWAY_MAP } = require('./lane-gateway-map.js');
const cloudDial = require('./cloud-dial.js');

test('gatewayUnitFor returns the mapped unit for worker-cloud', () => {
  assert.equal(gw.gatewayUnitFor('worker-cloud'), 'cloud-providers-gw1.service');
});

test('gatewayUnitFor returns null for a lane not in the mapping and with no URL', () => {
  assert.equal(gw.gatewayUnitFor('worker-3090'), null);
  assert.equal(gw.gatewayUnitFor({}), null);
  assert.equal(gw.gatewayUnitFor(null), null);
});

test('gatewayUnitFor uses the mapping when port discovery fails (no systemd dir)', () => {
  const env = { ...process.env, AGENT_MANAGER_SYSTEMD_USER_DIR: '/nonexistent' };
  assert.equal(gw.gatewayUnitFor('worker-cloud', env), 'cloud-providers-gw1.service');
});

test('gatewayUnitFor still discovers by port when a matching unit exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-'));
  const unit = 'cloud-providers-gw1.service';
  fs.writeFileSync(path.join(dir, unit), '[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=7450\n');
  const env = { ...process.env, AGENT_MANAGER_SYSTEMD_USER_DIR: dir };
  const lane = { ollamaUrl: 'http://127.0.0.1:7450' };
  assert.equal(gw.gatewayUnitFor(lane, env), unit);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('isGatewayActive returns true when the fake run says active', () => {
  const run = (args) => {
    if (args[0] === 'is-active') return 'active';
    return '';
  };
  assert.equal(gw.isGatewayActive('cloud-providers-gw1.service', { run }), true);
});

test('isGatewayActive returns false when the unit is not active', () => {
  const run = (args) => {
    if (args[0] === 'is-active') return 'inactive';
    return '';
  };
  assert.equal(gw.isGatewayActive('cloud-providers-gw1.service', { run }), false);
});

test('isGatewayActive returns false when run throws', () => {
  const run = () => { throw new Error('systemctl failed'); };
  assert.equal(gw.isGatewayActive('cloud-providers-gw1.service', { run }), false);
});

test('startGateway returns ok:true when the unit becomes active', () => {
  const run = (args) => {
    if (args[0] === 'start') return '';
    if (args[0] === 'is-active') return 'active';
    return '';
  };
  const result = gw.startGateway('cloud-providers-gw1.service', { run });
  assert.equal(result.ok, true);
  assert.equal(result.active, true);
  assert.equal(result.error, undefined);
});

test('startGateway returns ok:false when start throws', () => {
  const run = (args) => {
    if (args[0] === 'start') throw new Error('start failed');
    if (args[0] === 'is-active') return 'inactive';
    return '';
  };
  const result = gw.startGateway('cloud-providers-gw1.service', { run });
  assert.equal(result.ok, false);
  assert.equal(result.active, false);
  assert.match(result.error, /start failed/);
});

test('startGateway returns ok:false when the unit does not become active', () => {
  const run = (args) => {
    if (args[0] === 'start') return '';
    if (args[0] === 'is-active') return 'inactive';
    return '';
  };
  const result = gw.startGateway('cloud-providers-gw1.service', { run });
  assert.equal(result.ok, false);
  assert.equal(result.active, false);
  assert.match(result.error, /did not become active/);
});

test('stopGateway returns ok:true when the unit stops', () => {
  const run = (args) => {
    if (args[0] === 'stop') return '';
    if (args[0] === 'is-active') return 'inactive';
    return '';
  };
  const result = gw.stopGateway('cloud-providers-gw1.service', { run });
  assert.equal(result.ok, true);
  assert.equal(result.active, false);
  assert.equal(result.error, undefined);
});

test('stopGateway returns ok:false when stop throws', () => {
  const run = (args) => {
    if (args[0] === 'stop') throw new Error('stop failed');
    if (args[0] === 'is-active') return 'active';
    return '';
  };
  const result = gw.stopGateway('cloud-providers-gw1.service', { run });
  assert.equal(result.ok, false);
  assert.equal(result.active, true);
  assert.match(result.error, /stop failed/);
});

test('stopGateway returns ok:false when the unit stays active after stop', () => {
  const run = (args) => {
    if (args[0] === 'stop') return '';
    if (args[0] === 'is-active') return 'active';
    return '';
  };
  const result = gw.stopGateway('cloud-providers-gw1.service', { run });
  assert.equal(result.ok, false);
  assert.equal(result.active, true);
  assert.match(result.error, /still active after stop/);
});

test('startGateway reports a non-Error throw as its string value in error', () => {
  const run = (args) => {
    if (args[0] === 'start') throw 'boom';
    if (args[0] === 'is-active') return 'inactive';
    return '';
  };
  const result = gw.startGateway('cloud-providers-gw1.service', { run });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'boom');
});

test('stopGateway reports a non-Error throw as its string value in error', () => {
  const run = (args) => {
    if (args[0] === 'stop') throw 'boom';
    if (args[0] === 'is-active') return 'active';
    return '';
  };
  const result = gw.stopGateway('cloud-providers-gw1.service', { run });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'boom');
});

test('lane-gateway-map exports worker-cloud -> cloud-providers-gw1.service', () => {
  assert.equal(LANE_GATEWAY_MAP['worker-cloud'], 'cloud-providers-gw1.service');
});

test('pin flow does not emit "no cloud-providers gateway unit serves worker-cloud" when unit is mapped', () => {
  // Set up a minimal environment for the pin test.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-'));
  const queueDir = path.join(stateDir, 'queue');
  fs.mkdirSync(path.join(queueDir, 'pending'), { recursive: true });
  fs.mkdirSync(path.join(queueDir, 'drafting'), { recursive: true });

  // Write a pending task.
  const taskId = 'test-task-123';
  fs.writeFileSync(
    path.join(queueDir, 'pending', `${taskId}.json`),
    JSON.stringify({ id: taskId, title: 'Test', pinnedWorker: null })
  );

  // Write a lanes file that includes worker-cloud. The lanes registry is a JSON array.
  const lanesPath = path.join(stateDir, 'lanes.json');
  fs.writeFileSync(
    lanesPath,
    JSON.stringify([{ id: 'worker-cloud', gpu: 'cloud', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7450', model: 'haiku', enabled: true }])
  );

  // Write a worker-switch marker file that reports worker-cloud as off.
  // isSwitchedOff checks for a file named after the lane id in the disabled-workers dir.
  const disabledWorkersDir = path.join(stateDir, 'disabled-workers');
  fs.mkdirSync(disabledWorkersDir, { recursive: true });
  fs.writeFileSync(path.join(disabledWorkersDir, 'worker-cloud'), '{}');

  // Write a projects.json that registers a project with this pipeline dir.
  const projectsPath = path.join(stateDir, 'projects.json');
  fs.writeFileSync(
    projectsPath,
    JSON.stringify([{ name: 'test', repoRoot: stateDir, pipelineDir: queueDir }])
  );

  const env = {
    ...process.env,
    HOME: stateDir,
    AGENT_MANAGER_LANES_PATH: lanesPath,
    AGENT_MANAGER_PROJECTS_PATH: projectsPath,
    AGENT_MANAGER_DISABLED_WORKERS_DIR: disabledWorkersDir,
    AGENT_MANAGER_SYSTEMD_USER_DIR: '/nonexistent', // force mapping to be used
  };

  // Import pinned-lane after setting up the environment.
  const pl = require('./pinned-lane.js');

  // The pin should succeed (no error about no gateway unit) because the mapping provides the unit.
  // We don't actually start systemctl, so we need to inject a fake gateway.
  let startedUnit = null;
  const fakeGateway = {
    ...gw,
    startGateway: (unit, opts) => {
      startedUnit = unit;
      return { ok: true, active: true };
    },
  };

  // pinTaskToLane should not throw about no gateway unit.
  assert.doesNotThrow(() => {
    pl.pinTaskToLane(taskId, 'worker-cloud', { env, queueDir, gateway: fakeGateway });
  }, 'pin should not throw about no gateway unit when mapping exists');

  // The unit started should be the mapped one.
  assert.equal(startedUnit, 'cloud-providers-gw1.service');

  // Clean up.
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('cloud-dial capacity for worker-cloud is 4', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-dial-'));
  const file = path.join(dir, 'state', 'cloud-dial.json');
  const env = { ...process.env, AGENT_MANAGER_CLOUD_DIAL_PATH: file };

  // Set the dial to 4.
  cloudDial.setCount(4, 'test', env);

  // worker-cloud should be on (rank 0 < count 4).
  assert.equal(cloudDial.isLaneOff('worker-cloud', env), false);

  // Clean up.
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- a node names its gateway units am-cloud-gateway<N>.service (grimm): found by port like the cloud-providers-gw<N> units of wok (carried) ---

function unitDirWith(units) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-names-'));
  for (const [name, port] of Object.entries(units)) fs.writeFileSync(path.join(dir, name), `[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=${port}\n`);
  return dir;
}

test('gatewayUnitFor finds an am-cloud-gateway<N> unit by the lane port', () => {
  const dir = unitDirWith({ 'am-cloud-gateway4.service': 7453, 'am-cloud-gateway5.service': 7454 });
  const env = { ...process.env, AGENT_MANAGER_SYSTEMD_USER_DIR: dir };
  assert.equal(gw.gatewayUnitFor({ id: 'worker-cloud4', ollamaUrl: 'http://127.0.0.1:7453' }, env), 'am-cloud-gateway4.service');
  assert.equal(gw.gatewayUnitFor({ id: 'worker-cloud5', ollamaUrl: 'http://127.0.0.1:7454' }, env), 'am-cloud-gateway5.service');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('gatewayUnitFor finds the first lane\'s unit that has no number', () => {
  const dir = unitDirWith({ 'am-cloud-gateway.service': 7450 });
  const env = { ...process.env, AGENT_MANAGER_SYSTEMD_USER_DIR: dir };
  assert.equal(gw.gatewayUnitFor({ id: 'worker-cloud-x', ollamaUrl: 'http://127.0.0.1:7450' }, env), 'am-cloud-gateway.service');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('both unit name families are found side by side, each by its own port', () => {
  const dir = unitDirWith({ 'cloud-providers-gw1.service': 7450, 'am-cloud-gateway4.service': 7453 });
  const env = { ...process.env, AGENT_MANAGER_SYSTEMD_USER_DIR: dir };
  assert.equal(gw.gatewayUnitFor({ id: 'a', ollamaUrl: 'http://127.0.0.1:7450' }, env), 'cloud-providers-gw1.service');
  assert.equal(gw.gatewayUnitFor({ id: 'b', ollamaUrl: 'http://127.0.0.1:7453' }, env), 'am-cloud-gateway4.service');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('files that are not gateway units are ignored even when they carry the port', () => {
  const bad = ['am-cloud-gateway-extra.service', 'my-am-cloud-gateway4.service', 'am-cloud-gateway4.service.bak', 'xcloud-providers-gw1.service', 'am-cloud-gateway4.timer', 'am-cloud-gateway4a.service'];
  const dir = unitDirWith(Object.fromEntries(bad.map((n) => [n, 7999])));
  const env = { ...process.env, AGENT_MANAGER_SYSTEMD_USER_DIR: dir };
  assert.equal(gw.gatewayUnitFor({ id: 'z', ollamaUrl: 'http://127.0.0.1:7999' }, env), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a lane whose port no unit serves still gets null (the pin refuses instead of starting something else)', () => {
  const dir = unitDirWith({ 'am-cloud-gateway4.service': 7453 });
  const env = { ...process.env, AGENT_MANAGER_SYSTEMD_USER_DIR: dir };
  assert.equal(gw.gatewayUnitFor({ id: 'q', ollamaUrl: 'http://127.0.0.1:7777' }, env), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a pin on a node lane starts that lane\'s am-cloud-gateway<N> unit and records it', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-node-'));
  const queueDir = path.join(stateDir, 'queue');
  fs.mkdirSync(path.join(queueDir, 'pending'), { recursive: true });
  const taskId = 'node-lane-task-1';
  fs.writeFileSync(path.join(queueDir, 'pending', `${taskId}.json`), JSON.stringify({ id: taskId, title: 'Test', pinnedWorker: null }));
  const lanesPath = path.join(stateDir, 'lanes.json');
  fs.writeFileSync(lanesPath, JSON.stringify([{ id: 'worker-cloud4', gpu: 'cloud', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7453', model: 'haiku', enabled: true }]));
  const disabledDir = path.join(stateDir, 'disabled-workers');
  fs.mkdirSync(disabledDir, { recursive: true });
  fs.writeFileSync(path.join(disabledDir, 'worker-cloud4'), '{}');
  const unitsDir = unitDirWith({ 'am-cloud-gateway4.service': 7453 });
  const env = { ...process.env, HOME: stateDir, AGENT_MANAGER_LANES_PATH: lanesPath, AGENT_MANAGER_DISABLED_WORKERS_DIR: disabledDir, AGENT_MANAGER_SYSTEMD_USER_DIR: unitsDir };
  const pl = require('./pinned-lane.js');
  let startedUnit = null;
  const fakeGateway = { ...gw, isGatewayActive: () => false, startGateway: (unit) => { startedUnit = unit; return { ok: true, active: true }; } };
  pl.pinTaskToLane(taskId, 'worker-cloud4', { env, queueDir, gateway: fakeGateway });
  assert.equal(startedUnit, 'am-cloud-gateway4.service');
  const pin = JSON.parse(fs.readFileSync(path.join(stateDir, '.local', 'state', 'agent-manager', 'pinned-lanes', 'worker-cloud4.json'), 'utf8'));
  assert.equal(pin.unit, 'am-cloud-gateway4.service');
  assert.equal(pin.taskId, taskId);
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(unitsDir, { recursive: true, force: true });
});
