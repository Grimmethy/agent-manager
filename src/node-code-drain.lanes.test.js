'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { drainStep } = require('./node-code-drain.js');
const workerSwitch = require('./worker-switch.js');
const { PENDING_FILE } = require('./node-code-restart.js');

const NOW = Date.parse('2026-12-24T05:00:00.000Z');

// A temp pipeline with a pending record, a temp switch directory, and injected lanes, systemctl (run) and notify. Nothing real is restarted.
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-code-drain-lanes-'));
  const pipelineDir = path.join(root, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'instances'), { recursive: true });
  fs.writeFileSync(path.join(pipelineDir, 'instances', PENDING_FILE), JSON.stringify({ newSha: 'a'.repeat(40), since: new Date(NOW).toISOString(), units: true, pipeline: false }));
  const env = { AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(root, 'switch') };
  const statuses = {};
  const runs = [];
  const notices = [];
  const state = { failUnit: null };
  const run = (cmd, args) => {
    runs.push(args[2]);
    if (state.failUnit && args[2] === state.failUnit) throw new Error('unit failed');
    return '';
  };
  const notify = (message) => {
    notices.push(message);
    return { sent: true };
  };
  // The lanes list given to one heartbeat: ids are the lanes switched on now; statuses are read live from the shared object.
  const step = (laneIds) => drainStep({
    pipelineDir,
    env,
    now: NOW,
    drafts: () => false,
    lanes: () => laneIds.map((id) => ({ laneId: id, status: statuses[id] })),
    laneIds: () => laneIds,
    run,
    notify,
  });
  return { env, statuses, runs, notices, step, state, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('two idle lanes restart at the second heartbeat and are no longer held; the busy one keeps building until its own build ends', () => {
  const s = setup();
  try {
    const lanes = ['worker-a', 'worker-b', 'worker-c'];
    s.statuses['worker-a'] = 'idle';
    s.statuses['worker-b'] = 'idle';
    s.statuses['worker-c'] = 'working';
    assert.equal(s.step(lanes), 'waiting');
    assert.deepEqual(s.runs, ['am-node-pull.service']);
    assert.equal(s.step(lanes), 'waiting');
    assert.deepEqual(s.runs, ['am-node-pull.service', 'am-node-worker-a.service', 'am-node-worker-b.service']);
    assert.equal(workerSwitch.nodePauseHolds('worker-a', s.env, NOW), false);
    assert.equal(workerSwitch.nodePauseHolds('worker-b', s.env, NOW), false);
    assert.equal(workerSwitch.nodePauseHolds('worker-c', s.env, NOW), true);
    s.statuses['worker-c'] = 'idle';
    assert.equal(s.step(lanes), 'ready');
    assert.deepEqual(s.runs.slice(3), ['am-node-worker-c.service']);
    assert.equal(s.notices.length, 0);
  } finally {
    s.cleanup();
  }
});

test('a lane seen for the first time in this step is not restarted yet', () => {
  const s = setup();
  try {
    s.statuses['worker-a'] = 'idle';
    s.statuses['worker-n'] = 'idle';
    assert.equal(s.step(['worker-a']), 'waiting');
    assert.equal(s.step(['worker-a', 'worker-n']), 'waiting');
    assert.deepEqual(s.runs, ['am-node-pull.service', 'am-node-worker-a.service']);
    assert.equal(workerSwitch.nodePauseHolds('worker-n', s.env, NOW), true);
  } finally {
    s.cleanup();
  }
});

test('a failed lane restart sends one urgent notice and the other lanes still restart', () => {
  const s = setup();
  try {
    const lanes = ['worker-a', 'worker-b'];
    s.statuses['worker-a'] = 'idle';
    s.statuses['worker-b'] = 'idle';
    assert.equal(s.step(lanes), 'waiting');
    s.state.failUnit = 'am-node-worker-a.service';
    assert.equal(s.step(lanes), 'ready');
    assert.ok(s.runs.includes('am-node-worker-b.service'));
    assert.equal(s.notices.length, 1);
    assert.equal(s.notices[0].level, 'urgent');
    assert.ok(s.notices[0].key.startsWith('code-restart-failed:'), s.notices[0].key);
    assert.ok(s.notices[0].text.includes('worker-a'), s.notices[0].text);
    assert.ok(s.notices[0].text.includes('aaaaaaaa'), s.notices[0].text);
  } finally {
    s.cleanup();
  }
});

test('a lane switched on later is restarted without being named in AGENT_MANAGER_CODE_RESTART_UNITS', () => {
  const s = setup();
  try {
    s.statuses['worker-a'] = 'idle';
    s.statuses['worker-late'] = 'idle';
    assert.equal(s.step(['worker-a']), 'waiting');
    assert.equal(s.step(['worker-a', 'worker-late']), 'waiting');
    assert.ok(!s.runs.includes('am-node-worker-late.service'));
    assert.equal(s.step(['worker-a', 'worker-late']), 'ready');
    assert.ok(s.runs.includes('am-node-worker-late.service'));
    assert.equal(s.env.AGENT_MANAGER_CODE_RESTART_UNITS, undefined);
  } finally {
    s.cleanup();
  }
});

// Lanes this node does not run (no heartbeat, no drafting task) are skipped, not waited for; an unreadable heartbeat and a drafting task still hold.
function skipSetup(recordExtra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-code-drain-lanes-'));
  const pipelineDir = path.join(root, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'instances'), { recursive: true });
  fs.writeFileSync(path.join(pipelineDir, 'instances', PENDING_FILE), JSON.stringify({ newSha: 'a'.repeat(40), since: new Date(NOW).toISOString(), units: false, pipeline: false, ...recordExtra }));
  const env = { AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(root, 'switch') };
  const runs = [];
  const run = (cmd, args) => { runs.push(args[2]); return ''; };
  const notify = () => ({ sent: true });
  return { root, pipelineDir, env, runs, run, notify, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('a switched-on lane with no heartbeat and no drafting task is skipped: the drain reaches ready and its unit is not restarted', () => {
  const s = skipSetup();
  try {
    const ids = ['worker-local', 'worker-cloud2'];
    const statuses = { 'worker-cloud2': 'idle' };
    const step = () => drainStep({ pipelineDir: s.pipelineDir, env: s.env, now: NOW, drafts: () => false, lanes: () => ids.map((id) => ({ laneId: id, status: statuses[id] })), laneIds: () => ids, run: s.run, notify: s.notify });
    assert.equal(step(), 'waiting');
    assert.equal(step(), 'ready');
    assert.ok(!s.runs.includes('am-node-worker-local.service'));
    assert.ok(s.runs.includes('am-node-worker-cloud2.service'));
    const rec = JSON.parse(fs.readFileSync(path.join(s.pipelineDir, 'instances', PENDING_FILE), 'utf8'));
    assert.deepEqual(rec.lanesSkipped, ['worker-local']);
  } finally {
    s.cleanup();
  }
});

test('a marker on disk that holds a lane with no heartbeat finishes: ready, and its own pause is cleared', () => {
  const s = skipSetup({ lanesLeft: ['worker-local'] });
  try {
    workerSwitch.setPause('node', { source: 'code-sync', reason: 'test', ttlMin: 10, lanes: ['worker-local'] }, s.env, NOW);
    const result = drainStep({ pipelineDir: s.pipelineDir, env: s.env, now: NOW, drafts: () => false, lanes: () => [], laneIds: () => ['worker-local'], run: s.run, notify: s.notify });
    assert.equal(result, 'ready');
    assert.equal(workerSwitch.nodePauseHolds('worker-local', s.env, NOW), false);
    assert.ok(!s.runs.includes('am-node-worker-local.service'));
  } finally {
    s.cleanup();
  }
});

test('a lane whose heartbeat file cannot be read still holds the drain', () => {
  const s = skipSetup();
  try {
    const step = () => drainStep({ pipelineDir: s.pipelineDir, env: s.env, now: NOW, drafts: () => false, lanes: () => [{ laneId: 'worker-x', status: null }], laneIds: () => ['worker-x'], run: s.run, notify: s.notify });
    assert.equal(step(), 'waiting');
    assert.equal(step(), 'waiting');
    assert.ok(!s.runs.includes('am-node-worker-x.service'));
  } finally {
    s.cleanup();
  }
});

test('a lane with no heartbeat but a task in its drafting folder still holds the drain', () => {
  const s = skipSetup();
  try {
    fs.mkdirSync(path.join(s.pipelineDir, 'queue', 'drafting', 'worker-x'), { recursive: true });
    fs.writeFileSync(path.join(s.pipelineDir, 'queue', 'drafting', 'worker-x', 'task.md'), 'draft');
    const step = () => drainStep({ pipelineDir: s.pipelineDir, env: s.env, now: NOW, lanes: () => [], laneIds: () => ['worker-x'], run: s.run, notify: s.notify });
    assert.equal(step(), 'waiting');
    assert.equal(step(), 'waiting');
    assert.ok(!s.runs.includes('am-node-worker-x.service'));
    const rec = JSON.parse(fs.readFileSync(path.join(s.pipelineDir, 'instances', PENDING_FILE), 'utf8'));
    assert.deepEqual(rec.lanesLeft, ['worker-x']);
  } finally {
    s.cleanup();
  }
});

test('a pause of another source still answers blocked and nothing is restarted', () => {
  const s = setup();
  try {
    s.statuses['worker-a'] = 'idle';
    workerSwitch.setPause('node', { source: 'operator', ttlMin: 10 }, s.env, NOW);
    assert.equal(s.step(['worker-a']), 'blocked');
    assert.deepEqual(s.runs, []);
    assert.equal(workerSwitch.nodePauseHolds('worker-a', s.env, NOW), true);
  } finally {
    s.cleanup();
  }
});
