'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getLanes } = require('./lanes.js');

// A throwaway one-shot folder holding the given files (name -> object or raw string). Never reads the real one-shot folder.
function oneShotFolder(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-lanes-test-'));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

// A registry file with the given entries; returns its path. Never reads the real <repo>/lanes.json.
function registryFile(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-lanes-registry-'));
  const file = path.join(dir, 'lanes.json');
  fs.writeFileSync(file, JSON.stringify(entries));
  return file;
}

const NO_REGISTRY = path.join(os.tmpdir(), `one-shot-lanes-no-registry-${process.pid}.json`);
const NO_FOLDER = path.join(os.tmpdir(), `one-shot-lanes-no-folder-${process.pid}`);
const CLOUD = { gpu: 'cloudgw', ollamaUrl: 'http://gw.example:8080', model: 'claude-test' };

function env(oneShotDir, registry = NO_REGISTRY) {
  return { AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_LANES_PATH: registry, AGENT_MANAGER_ONE_SHOT_DIR: oneShotDir };
}

test('one-shot: a valid entry adds exactly one cloud lane after the host lane', () => {
  const lanes = getLanes(env(oneShotFolder({ 'a1.json': CLOUD })));
  assert.deepEqual(lanes.map((l) => l.id), ['worker-3090', 'worker-once1']);
  const lane = lanes[1];
  assert.equal(lane.provider, 'cloud');
  assert.equal(lane.cloud, true);
  assert.equal(lane.preempt, 'never');
  assert.equal(lane.env.OLLAMA_URL, 'http://gw.example:8080');
  assert.equal(lane.env.LOCAL_MODEL, 'claude-test');
  assert.equal(lane.env.AGENT_MANAGER_LANE_NUM_CTX, '160000');
});

test('one-shot: a missing folder adds nothing (output equals the host-only list)', () => {
  assert.deepEqual(getLanes(env(NO_FOLDER)), [{
    id: 'worker-3090', gpu: '3090', env: {}, local: true, slow: false, numCtx: null, numBatch: null, reviewer: true,
    reviewerId: 'reviewer', preempt: 'always', taskClasses: null, model: null, tier: null, reserve: 'auto',
  }]);
});

test('one-shot: an empty folder adds nothing (output equals the no-folder output)', () => {
  assert.deepEqual(getLanes(env(oneShotFolder({}))), getLanes(env(NO_FOLDER)));
});

test('one-shot: a lane sharing OLLAMA_URL with a registry lane is refused by the endpoint rule (registry lane kept)', () => {
  const registry = registryFile([{ gpu: 'rx580', ollamaUrl: 'http://gw.example:8080', model: 'm' }]);
  const lanes = getLanes(env(oneShotFolder({ 'a1.json': CLOUD }), registry));
  assert.deepEqual(lanes.map((l) => l.id), ['worker-3090', 'worker-rx580']);
  assert.equal(lanes[1].provider, undefined, 'the kept lane is the registry lane, not the one-shot one');
});

test('one-shot: an invalid file is skipped and a valid sibling survives', () => {
  const lanes = getLanes(env(oneShotFolder({
    'a1.json': { ...CLOUD, cloud: false },
    'a2.json': CLOUD,
  })));
  assert.deepEqual(lanes.map((l) => l.id), ['worker-3090', 'worker-once2']);
});
