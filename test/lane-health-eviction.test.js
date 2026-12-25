'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runDueProbes, readSamples, probeEndpoint } = require('../src/lane-health.js');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-health-'));
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-health-pipe-'));
  const laneId = 'worker-test';
  fs.writeFileSync(path.join(dir, `${laneId}.json`), JSON.stringify({ status: 'idle', lastHeartbeat: new Date().toISOString() }));
  const lanes = [{ id: laneId, model: 'qwen-test', numCtx: 16384 }];
  return { dir, pipelineDir, laneId, lanes };
}

const noOther = async () => ['qwen-test'];

test('probeEndpoint reports load_duration as loadMs and keeps ok/tps from eval fields', async () => {
  const post = async () => ({ eval_duration: 2e9, eval_count: 20, load_duration: 8e9 });
  const r = await probeEndpoint({ url: 'http://x', model: 'm', post });
  assert.equal(r.ok, true);
  assert.equal(Math.round(r.tps), 10);
  assert.equal(Math.round(r.loadMs), 8000);
});

test('a probe that loaded the model during the call is inconclusive: no sample written, lane-only cooldown set', async () => {
  const { dir, pipelineDir, laneId, lanes } = setup();
  const probe = async () => ({ ok: true, tps: 3, totalMs: 9000, error: null, loadMs: 8000 });
  const out = await runDueProbes({ lanes, instancesDir: dir, pipelineDir, env: {}, overrides: {}, probe, resident: noOther, leaseHeldFor: () => false });
  assert.equal(out.length, 1);
  assert.equal(out[0].evictedMidProbe, true);
  assert.equal(out[0].inconclusive, true);
  assert.equal(readSamples(dir, laneId).length, 0);
  const state = JSON.parse(fs.readFileSync(path.join(dir, `lane-health.${laneId}.json`), 'utf8'));
  assert.ok(state.lastInconclusiveAt);
});

test('slow but resident model (zero load time, low tok/s) is still recorded as a real sample', async () => {
  const { dir, pipelineDir, laneId, lanes } = setup();
  const probe = async () => ({ ok: true, tps: 2, totalMs: 9000, error: null, loadMs: 0 });
  const out = await runDueProbes({ lanes, instancesDir: dir, pipelineDir, env: {}, overrides: {}, probe, resident: noOther, leaseHeldFor: () => false });
  assert.equal(out.length, 1);
  assert.notEqual(out[0].inconclusive, true);
  const samples = readSamples(dir, laneId);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].ok, true);
  assert.equal(samples[0].tps, 2);
});
