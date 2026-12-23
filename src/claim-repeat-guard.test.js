'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { noteClaim, limitOf, DEFAULT_LIMIT } = require('./claim-repeat-guard');

// Each test works in its own temp pipeline dir; the real queue is never touched.
function setup(t, id = 'T-1') {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-repeat-'));
  t.after(() => fs.rmSync(pipelineDir, { recursive: true, force: true }));
  const dir = path.join(pipelineDir, 'queue', 'pending');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ taskId: id, title: 'demo', status: 'pending', history: [{ stage: 'created', at: 'x' }] }));
  return { pipelineDir, id };
}
const MIN = 60 * 1000;
const T0 = Date.parse('2026-12-05T08:00:00Z');

test('the third claim inside the window trips; the first two do not', (t) => {
  const { pipelineDir, id } = setup(t);
  const env = {};
  assert.equal(noteClaim(id, { pipelineDir, env, now: T0 }).trip, false);
  assert.equal(noteClaim(id, { pipelineDir, env, now: T0 + MIN }).trip, false);
  const r = noteClaim(id, { pipelineDir, env, now: T0 + 2 * MIN });
  assert.deepEqual([r.trip, r.count, r.limit], [true, 3, DEFAULT_LIMIT]);
});

test('a trip moves the record to blocked with a blocked history entry and a reason, and writes one notice', (t) => {
  const { pipelineDir, id } = setup(t);
  for (let i = 0; i < 3; i += 1) noteClaim(id, { pipelineDir, env: {}, now: T0 + i * MIN });
  assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'pending', `${id}.json`)), false);
  const rec = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'blocked', `${id}.json`), 'utf8'));
  assert.equal(rec.status, 'blocked');
  assert.match(rec.blockedReason, /claimed 3 times in 15 minutes with no result/);
  const last = rec.history[rec.history.length - 1];
  assert.equal(last.stage, 'blocked');
  assert.equal(rec.history.length, 2);
  const notices = fs.readFileSync(path.join(pipelineDir, 'queue', 'loop-notices.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].type, 'claim-repeat');
});

test('claims older than the window do not count', (t) => {
  const { pipelineDir, id } = setup(t);
  noteClaim(id, { pipelineDir, env: {}, now: T0 });
  noteClaim(id, { pipelineDir, env: {}, now: T0 + MIN });
  const r = noteClaim(id, { pipelineDir, env: {}, now: T0 + 16 * MIN });
  assert.equal(r.trip, false);
  assert.equal(r.count, 1);
  assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'pending', `${id}.json`)), true);
});

test('the window can be set; a claim exactly one window old is out', (t) => {
  const { pipelineDir, id } = setup(t);
  const env = { AGENT_MANAGER_CLAIM_REPEAT_WINDOW_MIN: '5' };
  noteClaim(id, { pipelineDir, env, now: T0 });
  noteClaim(id, { pipelineDir, env, now: T0 + MIN });
  const r = noteClaim(id, { pipelineDir, env, now: T0 + 5 * MIN });
  assert.equal(r.count, 2);
  assert.equal(r.trip, false);
});

test('claims of different tasks are counted apart', (t) => {
  const { pipelineDir, id } = setup(t);
  for (let i = 0; i < 2; i += 1) noteClaim(id, { pipelineDir, env: {}, now: T0 + i * MIN });
  assert.equal(noteClaim('OTHER', { pipelineDir, env: {}, now: T0 + 2 * MIN }).trip, false);
  assert.equal(noteClaim('OTHER', { pipelineDir, env: {}, now: T0 + 3 * MIN }).count, 2);
});

test('the limit is read from the env: 2 trips earlier, 0 and off switch the guard off, junk falls back to 3', (t) => {
  assert.equal(limitOf({ AGENT_MANAGER_CLAIM_REPEAT_LIMIT: '2' }), 2);
  assert.equal(limitOf({ AGENT_MANAGER_CLAIM_REPEAT_LIMIT: '0' }), 0);
  assert.equal(limitOf({ AGENT_MANAGER_CLAIM_REPEAT_LIMIT: 'off' }), 0);
  assert.equal(limitOf({ AGENT_MANAGER_CLAIM_REPEAT_LIMIT: 'abc' }), 3);
  assert.equal(limitOf({ AGENT_MANAGER_CLAIM_REPEAT_LIMIT: '-4' }), 3);
  assert.equal(limitOf({}), 3);
  const { pipelineDir, id } = setup(t);
  const env = { AGENT_MANAGER_CLAIM_REPEAT_LIMIT: '2' };
  noteClaim(id, { pipelineDir, env, now: T0 });
  assert.equal(noteClaim(id, { pipelineDir, env, now: T0 + MIN }).trip, true);
  const off = setup(t, 'T-2');
  for (let i = 0; i < 6; i += 1) assert.equal(noteClaim('T-2', { pipelineDir: off.pipelineDir, env: { AGENT_MANAGER_CLAIM_REPEAT_LIMIT: 'off' }, now: T0 + i * MIN }).trip, false);
});

test('after a trip the count starts again, so the same task is not tripped on the very next claim', (t) => {
  const { pipelineDir, id } = setup(t);
  for (let i = 0; i < 3; i += 1) noteClaim(id, { pipelineDir, env: {}, now: T0 + i * MIN });
  assert.equal(noteClaim(id, { pipelineDir, env: {}, now: T0 + 3 * MIN }).count, 1);
});

test('a trip on a task whose record is gone still reports the trip and never throws', (t) => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-repeat-'));
  t.after(() => fs.rmSync(pipelineDir, { recursive: true, force: true }));
  for (let i = 0; i < 2; i += 1) noteClaim('GONE', { pipelineDir, env: {}, now: T0 + i * MIN });
  assert.equal(noteClaim('GONE', { pipelineDir, env: {}, now: T0 + 2 * MIN }).trip, true);
});

test('a corrupt ledger file is treated as empty', (t) => {
  const { pipelineDir, id } = setup(t);
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'claim-ledger.json'), '{not json');
  assert.deepEqual(noteClaim(id, { pipelineDir, env: {}, now: T0 }), { trip: false, count: 1, limit: 3 });
});

test('the CLI exits 3 on the tripping claim and 0 before it', (t) => {
  const { execFileSync, spawnSync } = require('child_process');
  const { pipelineDir, id } = setup(t);
  const run = () => spawnSync(process.execPath, [path.join(__dirname, 'claim-repeat-guard.js'), id], { env: { ...process.env, AGENT_MANAGER_PIPELINE_DIR: pipelineDir, AGENT_MANAGER_CLAIM_REPEAT_LIMIT: '2' } }).status;
  assert.equal(run(), 0);
  assert.equal(run(), 3);
  assert.equal(spawnSync(process.execPath, [path.join(__dirname, 'claim-repeat-guard.js')]).status, 2);
  void execFileSync;
});

test('scripts/local-worker.sh calls the guard before the claim move and skips on exit 3', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'local-worker.sh'), 'utf8');
  const call = src.indexOf('claim-repeat-guard.js" "$task_id"');
  const skip = src.indexOf('cr_rc" -eq 3', call);
  const move = src.indexOf('actual claim action', call);
  assert.ok(call > 0 && skip > call && move > skip, 'guard call, then the exit-3 skip, then the claim move');
  assert.match(src.slice(skip, move), /claim_succeeded=false/);
});

// Claims whose draft finished or whose review completed stop counting (the task's own history, read by timestamp).
function withRecord(t, id, record) {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-repeat-'));
  t.after(() => fs.rmSync(pipelineDir, { recursive: true, force: true }));
  const dir = path.join(pipelineDir, 'queue', 'pending');
  fs.mkdirSync(dir, { recursive: true });
  const body = typeof record === 'string' ? record : JSON.stringify({ taskId: id, title: 'demo', status: 'pending', ...record });
  fs.writeFileSync(path.join(dir, id + '.json'), body);
  return pipelineDir;
}
const atMs = (ms) => new Date(ms).toISOString();

test('the 22:02 to 22:16 history: two finished claims do not trip the third', (t) => {
  const id = 'T-1';
  const pipelineDir = withRecord(t, id, { implementResponse: 'a real draft', history: [
    { stage: 'draft-done', at: atMs(T0 + 2 * MIN) },
    { stage: 'review-started', at: atMs(T0 + 2 * MIN + 1000) },
    { stage: 'approved', at: atMs(T0 + 2 * MIN + 30000) },
    { stage: 'draft-done', at: atMs(T0 + 10 * MIN) },
    { stage: 'review-started', at: atMs(T0 + 10 * MIN + 1000) },
    { stage: 'approved', at: atMs(T0 + 10 * MIN + 30000) },
  ] });
  noteClaim(id, { pipelineDir, env: {}, now: T0 });
  noteClaim(id, { pipelineDir, env: {}, now: T0 + 3 * MIN });
  const r = noteClaim(id, { pipelineDir, env: {}, now: T0 + 14 * MIN });
  assert.deepEqual([r.trip, r.count], [false, 1]);
  assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'pending', id + '.json')), true);
});

test('an empty draft-done does not finish a claim: three such claims still trip', (t) => {
  const id = 'T-2';
  const pipelineDir = withRecord(t, id, { implementResponse: '', history: [{ stage: 'draft-done', at: atMs(T0 + 1000) }] });
  noteClaim(id, { pipelineDir, env: {}, now: T0 });
  noteClaim(id, { pipelineDir, env: {}, now: T0 + MIN });
  const r = noteClaim(id, { pipelineDir, env: {}, now: T0 + 2 * MIN });
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('two empty claims plus one whose draft finished: no trip; one more empty claim trips', (t) => {
  const id = 'T-3';
  const pipelineDir = withRecord(t, id, { implementResponse: 'a real draft', history: [{ stage: 'draft-done', at: atMs(T0 + 1000) }] });
  noteClaim(id, { pipelineDir, env: {}, now: T0 });
  noteClaim(id, { pipelineDir, env: {}, now: T0 + 3 * MIN });
  const r1 = noteClaim(id, { pipelineDir, env: {}, now: T0 + 6 * MIN });
  assert.deepEqual([r1.trip, r1.count], [false, 2]);
  const r2 = noteClaim(id, { pipelineDir, env: {}, now: T0 + 9 * MIN });
  assert.equal(r2.trip, true);
});

test('a review started but never finished, or a sweep approval with no review-started, still counts', (t) => {
  const started = withRecord(t, 'T-4', { implementResponse: 'x', history: [{ stage: 'review-started', at: atMs(T0 + 1000) }] });
  for (let i = 0; i < 2; i += 1) noteClaim('T-4', { pipelineDir: started, env: {}, now: T0 + i * MIN });
  assert.equal(noteClaim('T-4', { pipelineDir: started, env: {}, now: T0 + 2 * MIN }).trip, true);
  const sweep = withRecord(t, 'T-5', { implementResponse: 'x', history: [{ stage: 'approved', at: atMs(T0 + 1000) }] });
  for (let i = 0; i < 2; i += 1) noteClaim('T-5', { pipelineDir: sweep, env: {}, now: T0 + i * MIN });
  assert.equal(noteClaim('T-5', { pipelineDir: sweep, env: {}, now: T0 + 2 * MIN }).trip, true);
});

test('a completed review (review-started then blocked) stops counting its claim', (t) => {
  const id = 'T-6';
  const pipelineDir = withRecord(t, id, { implementResponse: 'x', history: [
    { stage: 'review-started', at: atMs(T0 + 1000) },
    { stage: 'blocked', at: atMs(T0 + 2000) },
  ] });
  noteClaim(id, { pipelineDir, env: {}, now: T0 });
  noteClaim(id, { pipelineDir, env: {}, now: T0 + MIN });
  const r = noteClaim(id, { pipelineDir, env: {}, now: T0 + 2 * MIN });
  assert.deepEqual([r.trip, r.count], [false, 2]);
});

test('an unreadable task record counts every claim, as before', (t) => {
  const id = 'T-7';
  const pipelineDir = withRecord(t, id, '{not json');
  noteClaim(id, { pipelineDir, env: {}, now: T0 });
  noteClaim(id, { pipelineDir, env: {}, now: T0 + MIN });
  assert.equal(noteClaim(id, { pipelineDir, env: {}, now: T0 + 2 * MIN }).trip, true);
});
