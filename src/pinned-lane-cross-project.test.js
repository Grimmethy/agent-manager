'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Cross-project pin tests (HUB1151). pinned-lane.js makes no model call, so nothing here stubs src/local-client.js.
// Fixtures are built in a temp directory at runtime. The gateway is an injected stub, so no systemd unit is touched.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pinTaskToLane, settlePins, taskPosition, readPin } = require('./pinned-lane.js');
const { setDisabled, isSwitchedOff } = require('./worker-switch.js');

const LANE = 'worker-cloud';
const REFUSAL = /is not registered in projects\.json; the pin is refused/;

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`);
}
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function makeEnv(root) {
  const env = {
    HOME: root,
    AGENT_MANAGER_PINNED_LANES_DIR: path.join(root, 'pins'),
    AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(root, 'switch'),
    AGENT_MANAGER_LANES_PATH: path.join(root, 'lanes.json'),
    AGENT_MANAGER_PROJECTS_PATH: path.join(root, 'projects.json'),
    AGENT_MANAGER_NODE_ID: '',
  };
  writeJson(env.AGENT_MANAGER_LANES_PATH, [{
    gpu: 'cloud', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7450', model: 'claude-haiku-5-5',
    taskClasses: ['adhoc'], preempt: 'never', enabled: true,
  }]);
  return env;
}

function makeProject(root, name) {
  const repoRoot = path.join(root, name);
  const pipelineDir = path.join(repoRoot, 'pipeline');
  const queueDir = path.join(pipelineDir, 'queue');
  fs.mkdirSync(queueDir, { recursive: true });
  return { label: name, repoRoot, pipelineDir, queueDir };
}

function registerProjects(env, projects) {
  writeJson(env.AGENT_MANAGER_PROJECTS_PATH, projects.map((p) => ({ label: p.label, repoRoot: p.repoRoot, pipelineDir: p.pipelineDir })));
}

function fakeGateway() {
  const calls = { start: 0, stop: 0 };
  return {
    calls,
    api: {
      gatewayUnitFor: () => 'cloud-providers-gw1.service',
      isGatewayActive: () => false,
      startGateway: () => { calls.start += 1; return { ok: true }; },
      stopGateway: () => { calls.stop += 1; return { ok: true }; },
    },
  };
}

function withTempRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-xproj-'));
  try { fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('pins a pending task from a registered non-active project and switches the lane off after it leaves', () => {
  withTempRoot((root) => {
    const env = makeEnv(root);
    const other = makeProject(root, 'other-project');
    registerProjects(env, [other]);
    const pendingFile = path.join(other.queueDir, 'pending', 't-pend.json');
    writeJson(pendingFile, { id: 't-pend', source: 'adhoc', history: [] });
    setDisabled(LANE, true, env);
    const gw = fakeGateway();

    const pin = pinTaskToLane('t-pend', LANE, { project: other.repoRoot, env, gateway: gw.api });

    assert.equal(pin.state, 'waiting');
    assert.equal(readJson(pendingFile).pinnedWorker, LANE);
    assert.equal(isSwitchedOff(LANE, env), false, 'the lane is on for the pin');
    assert.equal(gw.calls.start, 1);

    // The lane claims it: the task moves into that project's drafting/<lane>/.
    const draftingFile = path.join(other.queueDir, 'drafting', LANE, 't-pend.json');
    writeJson(draftingFile, readJson(pendingFile));
    fs.unlinkSync(pendingFile);
    assert.equal(taskPosition(readPin(LANE, env)), 'working');

    // The lane finishes it: the task leaves the lane, so the pin settles and the lane goes off.
    fs.unlinkSync(draftingFile);
    writeJson(path.join(other.queueDir, 'review', 't-pend.json'), { id: 't-pend', history: [] });
    const settled = settlePins({ env, gateway: gw.api });

    assert.equal(settled.length, 1);
    assert.equal(settled[0].settled, true);
    assert.equal(isSwitchedOff(LANE, env), true, 'the lane is off after drafting');
    assert.equal(gw.calls.stop, 1);
    assert.equal(readPin(LANE, env), null);
  });
});

test('pins an adhoc task from a registered non-active project by moving it into that project pending/', () => {
  withTempRoot((root) => {
    const env = makeEnv(root);
    const other = makeProject(root, 'other-project');
    registerProjects(env, [other]);
    const adhocFile = path.join(other.queueDir, 'adhoc', 't-adhoc.json');
    const pendingFile = path.join(other.queueDir, 'pending', 't-adhoc.json');
    writeJson(adhocFile, { id: 't-adhoc', source: 'adhoc', history: [] });
    setDisabled(LANE, true, env);
    const gw = fakeGateway();

    const pin = pinTaskToLane('t-adhoc', LANE, { project: other.repoRoot, env, gateway: gw.api });

    assert.equal(pin.state, 'waiting');
    assert.equal(fs.existsSync(adhocFile), false, 'the adhoc file is moved');
    const moved = readJson(pendingFile);
    assert.equal(moved.pinnedWorker, LANE);
    assert.ok(moved.history.some((h) => h.stage === 'operator-assigned'));
    assert.equal(isSwitchedOff(LANE, env), false);
  });
});

test('refuses a project that is not registered, with the reason, and drafts nothing', () => {
  withTempRoot((root) => {
    const env = makeEnv(root);
    const other = makeProject(root, 'other-project');
    const rogue = makeProject(root, 'rogue-project');
    registerProjects(env, [other]);
    const roguePending = path.join(rogue.queueDir, 'pending', 't-rogue.json');
    writeJson(roguePending, { id: 't-rogue', source: 'adhoc', history: [] });
    setDisabled(LANE, true, env);
    const gw = fakeGateway();

    assert.throws(
      () => pinTaskToLane('t-rogue', LANE, { project: rogue.repoRoot, env, gateway: gw.api }),
      (e) => REFUSAL.test(e.message),
    );
    assert.equal(readPin(LANE, env), null, 'no pin record is written');
    assert.equal(isSwitchedOff(LANE, env), true, 'the lane stays off');
    assert.equal(gw.calls.start, 0, 'the gateway is not started');
    assert.equal(readJson(roguePending).pinnedWorker, undefined, 'the task is not stamped');
  });
});
