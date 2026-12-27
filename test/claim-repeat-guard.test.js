'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { noteClaim } = require('../src/claim-repeat-guard');

const MIN = 60 * 1000;
const T0 = Date.parse('2026-12-05T08:00:00Z');

// Each test works in its own temp pipeline dir (temp HOME-style state); the real queue is never touched.
function setup(t, id = 'T-1') {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-repeat-guard-'));
  t.after(() => fs.rmSync(pipelineDir, { recursive: true, force: true }));
  const dir = path.join(pipelineDir, 'queue', 'pending');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ taskId: id, title: 'demo', status: 'pending', history: [{ stage: 'created', at: new Date(T0 - MIN).toISOString() }] }));
  return { pipelineDir, id };
}

// Appends one history entry (for example a release or a result record) to the task's pending record.
function addHistory(pipelineDir, id, stage, now) {
  const file = path.join(pipelineDir, 'queue', 'pending', `${id}.json`);
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  rec.history.push({ stage, at: new Date(now).toISOString() });
  fs.writeFileSync(file, JSON.stringify(rec));
}

test('three unprogressed claims block, and the blocked reason names the claim id', (t) => {
  const { pipelineDir, id } = setup(t);
  const env = {};
  assert.equal(noteClaim(id, { pipelineDir, env, now: T0 }).trip, false);
  assert.equal(noteClaim(id, { pipelineDir, env, now: T0 + MIN }).trip, false);
  const r = noteClaim(id, { pipelineDir, env, claimId: 'CLAIM-3', now: T0 + 2 * MIN });
  assert.deepEqual([r.trip, r.count], [true, 3]);
  const rec = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'blocked', `${id}.json`), 'utf8'));
  assert.equal(rec.blockedReason, 'claim-repeat-guard: claim CLAIM-3 had no result (3 claims in 15 min)');
});

test('claim, release, claim within the window does not block', (t) => {
  const { pipelineDir, id } = setup(t);
  const env = {};
  noteClaim(id, { pipelineDir, env, now: T0 });
  addHistory(pipelineDir, id, 'released', T0 + MIN);
  const r = noteClaim(id, { pipelineDir, env, now: T0 + 2 * MIN });
  assert.equal(r.trip, false);
  assert.equal(r.count, 1);
  assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'pending', `${id}.json`)), true);
});

test('a result record also resets the count', (t) => {
  const { pipelineDir, id } = setup(t);
  const env = {};
  noteClaim(id, { pipelineDir, env, now: T0 });
  noteClaim(id, { pipelineDir, env, now: T0 + MIN });
  addHistory(pipelineDir, id, 'result', T0 + 2 * MIN);
  noteClaim(id, { pipelineDir, env, now: T0 + 3 * MIN });
  const r = noteClaim(id, { pipelineDir, env, now: T0 + 4 * MIN });
  assert.equal(r.trip, false);
  assert.equal(r.count, 2);
});
