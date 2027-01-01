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

// Appends a blocked history entry with the given detail to the task's pending record.
function addBlocked(pipelineDir, id, detail, now) {
  const file = path.join(pipelineDir, 'queue', 'pending', `${id}.json`);
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  rec.history.push({ stage: 'blocked', at: new Date(now).toISOString(), detail });
  fs.writeFileSync(file, JSON.stringify(rec));
}

const CONT = 'Agentic implement pass stopped mid-work -- requeued as continuation 1/2';

test('two claims each followed by a continuation entry do not trip a third claim', (t) => {
  const { pipelineDir, id } = setup(t);
  const env = {};
  noteClaim(id, { pipelineDir, env, now: T0 });
  addBlocked(pipelineDir, id, CONT, T0 + MIN / 2);
  noteClaim(id, { pipelineDir, env, now: T0 + MIN });
  addBlocked(pipelineDir, id, CONT, T0 + 1.5 * MIN);
  const r = noteClaim(id, { pipelineDir, env, now: T0 + 2 * MIN });
  assert.equal(r.trip, false);
  assert.equal(r.count, 1);
});

test('three claims with no continuation entry still trip', (t) => {
  const { pipelineDir, id } = setup(t);
  const env = {};
  noteClaim(id, { pipelineDir, env, now: T0 });
  noteClaim(id, { pipelineDir, env, now: T0 + MIN });
  const r = noteClaim(id, { pipelineDir, env, claimId: 'CLAIM-3', now: T0 + 2 * MIN });
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('a guard trip notice quoting a continuation does not finish a claim', (t) => {
  const { pipelineDir, id } = setup(t);
  const env = {};
  noteClaim(id, { pipelineDir, env, now: T0 });
  addBlocked(pipelineDir, id, `claim-repeat-guard: claim X had no result -- ${CONT}`, T0 + MIN / 2);
  noteClaim(id, { pipelineDir, env, now: T0 + MIN });
  addBlocked(pipelineDir, id, `claim-repeat-guard: claim Y had no result -- ${CONT}`, T0 + 1.5 * MIN);
  const r = noteClaim(id, { pipelineDir, env, now: T0 + 2 * MIN });
  assert.equal(r.trip, true);
  assert.equal(r.count, 3);
});

test('limit 0 or off turns the guard off: five claims never trip', (t) => {
  for (const v of ['0', 'off']) {
    const { pipelineDir, id } = setup(t);
    const env = { AGENT_MANAGER_CLAIM_REPEAT_LIMIT: v };
    let r = null;
    for (let k = 0; k < 5; k += 1) r = noteClaim(id, { pipelineDir, env, now: T0 + k * MIN });
    assert.deepEqual([r.trip, r.limit], [false, 0]);
    assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'pending', `${id}.json`)), true);
  }
});

test('an unparseable or negative limit falls back to the default of 3', (t) => {
  for (const v of ['abc', '-2']) {
    const { pipelineDir, id } = setup(t);
    const env = { AGENT_MANAGER_CLAIM_REPEAT_LIMIT: v };
    noteClaim(id, { pipelineDir, env, now: T0 });
    noteClaim(id, { pipelineDir, env, now: T0 + MIN });
    const r = noteClaim(id, { pipelineDir, env, now: T0 + 2 * MIN });
    assert.deepEqual([r.trip, r.limit], [true, 3]);
  }
});

test('a custom limit of 2 trips on the second unprogressed claim', (t) => {
  const { pipelineDir, id } = setup(t);
  const env = { AGENT_MANAGER_CLAIM_REPEAT_LIMIT: '2' };
  assert.equal(noteClaim(id, { pipelineDir, env, now: T0 }).trip, false);
  const r = noteClaim(id, { pipelineDir, env, now: T0 + MIN });
  assert.deepEqual([r.trip, r.count, r.limit], [true, 2, 2]);
});

test('the window bounds the count: claims two minutes apart do not trip a 1-minute window', (t) => {
  const { pipelineDir, id } = setup(t);
  const env = { AGENT_MANAGER_CLAIM_REPEAT_WINDOW_MIN: '1' };
  noteClaim(id, { pipelineDir, env, now: T0 });
  noteClaim(id, { pipelineDir, env, now: T0 + 2 * MIN });
  const r = noteClaim(id, { pipelineDir, env, now: T0 + 4 * MIN });
  assert.deepEqual([r.trip, r.count], [false, 1]);
});

test('a continuation entry without the N/M count does not finish a claim', (t) => {
  const { pipelineDir, id } = setup(t);
  const env = {};
  noteClaim(id, { pipelineDir, env, now: T0 });
  addBlocked(pipelineDir, id, 'Agentic implement pass stopped mid-work -- requeued as continuation', T0 + MIN / 2);
  noteClaim(id, { pipelineDir, env, now: T0 + MIN });
  const r = noteClaim(id, { pipelineDir, env, now: T0 + 2 * MIN });
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('an approved or needs-work verdict after a review finishes its claim', (t) => {
  for (const stage of ['approved', 'needs-work']) {
    const { pipelineDir, id } = setup(t);
    const env = {};
    noteClaim(id, { pipelineDir, env, now: T0 });
    addHistory(pipelineDir, id, 'review-started', T0 + MIN / 2);
    addHistory(pipelineDir, id, stage, T0 + 0.75 * MIN);
    noteClaim(id, { pipelineDir, env, now: T0 + MIN });
    const r = noteClaim(id, { pipelineDir, env, now: T0 + 2 * MIN });
    assert.deepEqual([r.trip, r.count], [false, 2]);
  }
});
