'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// A script lane (provider 'script': src/lanes.js puts AGENT_MANAGER_LANE_PROVIDER=script in its env) is never offered a review item by pickClaimableTasks,
// not even with AGENT_MANAGER_LANE_DOES_REVIEW=true and not even a review item pinned to it: its OLLAMA_URL is not a model server (2026-12-19, every vote
// from worker-tuner / worker-uiconf failed 'Ollama HTTP 404' and the task was blocked). A non-script lane with the switch on is still offered it.
// Run: node --test src/next-claimable-task-script-lane.test.js

const test = require('node:test');
const { beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CACHE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'nct-script-lane-cache-'));
process.env.AGENT_MANAGER_QUEUE_CACHE_DIR = CACHE_ROOT;
delete process.env.AGENT_MANAGER_PRIORITY_MODE;
process.on('exit', () => { try { fs.rmSync(CACHE_ROOT, { recursive: true, force: true }); } catch (_) { /* best-effort */ } });

const { pickClaimableTasks } = require('./next-claimable-task.js');

const KEYS = ['AGENT_MANAGER_LANE_DOES_REVIEW', 'AGENT_MANAGER_LANE_PROVIDER', 'LOCAL_WORKER_PIN_ONLY'];
let saved;
beforeEach(() => { saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]])); for (const k of KEYS) delete process.env[k]; });
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nct-script-lane-'));
  const pendingDir = path.join(root, 'queue', 'pending');
  const reviewDir = path.join(root, 'queue', 'review');
  fs.mkdirSync(pendingDir, { recursive: true });
  fs.mkdirSync(reviewDir, { recursive: true });
  const write = (dir, id, fields = {}) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, source: 'trouble_log', promptContext: {}, ...fields }, null, 2));
  return { pendingDir, reviewDir, write };
}

const names = (items) => [...items].map((x) => (typeof x === 'string' ? x : x.name)).sort();

test('switch on, provider script: the review item is not offered (the pending task still is)', { timeout: 10000 }, () => {
  process.env.AGENT_MANAGER_LANE_DOES_REVIEW = 'true';
  process.env.AGENT_MANAGER_LANE_PROVIDER = 'script';
  const s = setup();
  s.write(s.pendingDir, 'work');
  s.write(s.reviewDir, 'rev');
  assert.deepEqual(names(pickClaimableTasks(s.pendingDir, 'worker-tuner', { laneCount: 1 })), ['work.json']);
});

test('control: switch on, no provider set: the review item IS offered', { timeout: 10000 }, () => {
  process.env.AGENT_MANAGER_LANE_DOES_REVIEW = 'true';
  const s = setup();
  s.write(s.pendingDir, 'work');
  s.write(s.reviewDir, 'rev');
  assert.deepEqual(names(pickClaimableTasks(s.pendingDir, 'worker-tuner', { laneCount: 1 })), ['rev.json', 'work.json']);
});

test('provider script: a review item pinned to the script lane is not offered either (switch off and on)', { timeout: 10000 }, () => {
  process.env.AGENT_MANAGER_LANE_PROVIDER = 'script';
  for (const sw of [undefined, 'true']) {
    if (sw === undefined) delete process.env.AGENT_MANAGER_LANE_DOES_REVIEW; else process.env.AGENT_MANAGER_LANE_DOES_REVIEW = sw;
    const s = setup();
    s.write(s.pendingDir, 'work');
    s.write(s.reviewDir, 'pinned-rev', { pinnedWorker: 'worker-tuner' });
    assert.deepEqual(names(pickClaimableTasks(s.pendingDir, 'worker-tuner', { laneCount: 1 })), ['work.json'], `switch ${sw}`);
  }
});

test('src/lanes.js: a provider script lane carries AGENT_MANAGER_LANE_PROVIDER=script in its env, an ollama lane does not', { timeout: 10000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nct-script-lane-lanes-'));
  const lanesPath = path.join(dir, 'lanes.json');
  fs.writeFileSync(lanesPath, JSON.stringify([
    { gpu: 'tuner', ollamaUrl: 'http://127.0.0.1:7449', provider: 'script', taskClasses: ['llm_tune'] },
    { gpu: 'other', ollamaUrl: 'http://127.0.0.1:11999', model: 'm' },
  ]));
  const { getLanes } = require('./lanes.js');
  const lanes = getLanes({ AGENT_MANAGER_LANES_PATH: lanesPath, AGENT_MANAGER_LOCAL_GPU: 'hostgpu' });
  const tuner = lanes.find((l) => l.id === 'worker-tuner');
  const other = lanes.find((l) => l.id === 'worker-other');
  assert.ok(tuner && other, JSON.stringify(lanes.map((l) => l.id)));
  assert.equal(tuner.env.AGENT_MANAGER_LANE_PROVIDER, 'script');
  assert.equal(other.env.AGENT_MANAGER_LANE_PROVIDER, undefined);
});
