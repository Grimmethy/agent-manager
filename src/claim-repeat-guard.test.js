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
  assert.match(rec.blockedReason, /^claim-repeat-guard: claim .+ had no result \(3 claims in 15 min\)$/);
  const last = rec.history[rec.history.length - 1];
  assert.equal(last.stage, 'blocked');
  assert.equal(rec.history.length, 2);
  const notices = fs.readFileSync(path.join(pipelineDir, 'queue', 'loop-notices.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].type, 'claim-repeat');
});

test('claims that ended in a rejecting review and a requeue had a result', (t) => {
  const { pipelineDir, id } = setup(t);
  const file = path.join(pipelineDir, 'queue', 'pending', `${id}.json`);
  const at = (min) => new Date(T0 + min * MIN).toISOString();
  assert.equal(noteClaim(id, { pipelineDir, env: {}, now: T0 }).trip, false);
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rejected = (min) => [{ stage: 'draft-done', at: at(min) }, { stage: 'review-started', at: at(min) }, { stage: 'requeued', at: at(min), detail: 'review rejection -- cleared stale plan/implement state for fresh redraft' }];
  rec.history.push(...rejected(1));
  fs.writeFileSync(file, JSON.stringify(rec));
  assert.equal(noteClaim(id, { pipelineDir, env: {}, now: T0 + 2 * MIN }).trip, false);
  rec.history.push(...rejected(3));
  fs.writeFileSync(file, JSON.stringify(rec));
  const r = noteClaim(id, { pipelineDir, env: {}, now: T0 + 4 * MIN });
  assert.deepEqual([r.trip, r.count], [false, 1]);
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

test('the guard is off with limit 0 or off: four claims one minute apart keep the task pending and write no blocked record', (t) => {
  for (const v of ['0', 'off']) {
    const { pipelineDir, id } = setup(t, `T-OFF-${v}`);
    const env = { AGENT_MANAGER_CLAIM_REPEAT_LIMIT: v };
    for (let i = 0; i < 4; i += 1) assert.equal(noteClaim(id, { pipelineDir, env, now: T0 + i * MIN }).trip, false);
    assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'pending', `${id}.json`)), true);
    assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'blocked', `${id}.json`)), false);
    assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'loop-notices.jsonl')), false);
  }
});

test('limitOf takes only a positive whole number; 1.5, negatives, text and empty give the default', () => {
  assert.equal(limitOf({ AGENT_MANAGER_CLAIM_REPEAT_LIMIT: '2' }), 2);
  for (const v of ['1.5', 'abc', '-2', '']) assert.equal(limitOf({ AGENT_MANAGER_CLAIM_REPEAT_LIMIT: v }), DEFAULT_LIMIT);
});

test('a blocked entry requeued as a continuation finishes its claim, so the next claim does not trip', (t) => {
  const { pipelineDir, id } = setup(t);
  const file = path.join(pipelineDir, 'queue', 'pending', `${id}.json`);
  const env = {};
  noteClaim(id, { pipelineDir, env, now: T0 });
  noteClaim(id, { pipelineDir, env, now: T0 + MIN });
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  rec.history.push({ stage: 'blocked', at: new Date(T0 + MIN + 30 * 1000).toISOString(), detail: 'requeued as continuation 1/3' });
  fs.writeFileSync(file, JSON.stringify(rec));
  const r = noteClaim(id, { pipelineDir, env, now: T0 + 2 * MIN });
  assert.deepEqual([r.trip, r.count], [false, 2]);
});

test('a released or result record resets the count: claims before it no longer count', (t) => {
  for (const stage of ['released', 'result']) {
    const { pipelineDir, id } = setup(t, `T-RESET-${stage}`);
    const file = path.join(pipelineDir, 'queue', 'pending', `${id}.json`);
    const env = {};
    noteClaim(id, { pipelineDir, env, now: T0 });
    noteClaim(id, { pipelineDir, env, now: T0 + MIN });
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    rec.history.push({ stage, at: new Date(T0 + MIN + 30 * 1000).toISOString() });
    fs.writeFileSync(file, JSON.stringify(rec));
    const r = noteClaim(id, { pipelineDir, env, now: T0 + 2 * MIN });
    assert.deepEqual([r.trip, r.count], [false, 1]);
  }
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

// Guard-counting cases: each history is shortened to its stages, one claim per group, claims stamped 3 minutes apart.
const GUARD_ENTRY = { stage: 'blocked', detail: 'claim-repeat-guard: claim fixture-claim had no result (3 claims in 15 min)' };
function claimRun(t, id, groups) {
  const history = [];
  groups.forEach((group, c) => group.forEach((e, k) => {
    const entry = typeof e === 'string' ? { stage: e } : e;
    history.push({ ...entry, at: atMs(T0 + c * 3 * MIN + (k + 1) * 1000) });
  }));
  const pipelineDir = withRecord(t, id, { implementResponse: 'a real draft', history });
  let r = null;
  for (let c = 0; c < groups.length; c += 1) r = noteClaim(id, { pipelineDir, env: {}, now: T0 + c * 3 * MIN });
  return r;
}

test('history A (...1797976341641) shortened: the third claim does not trip', (t) => {
  const r = claimRun(t, 'T-8', [
    ['draft-started', 'plan-skip-named-change', 'orient-done', 'plan-done', 'blocked', 'draft-attempt', { stage: 'requeued', note: 'manually requeued from blocked/', requeueFeedback: 'Carried to node wok on claude-sonnet-5-5 after the earlier attempts stopped; take a different approach.' }, 'operator-assigned'],
    ['draft-started', 'plan-skip-named-change', 'orient-done', 'plan-done', 'revise', 'plan-skip-named-change', 'orient-done', 'plan-done', 'blocked', 'draft-attempt', { stage: 'requeued', note: 'manually requeued from blocked/', requeueFeedback: 'Carried to node wok on claude-opus-5-5 after the earlier attempts stopped; take a different approach.' }, 'operator-assigned'],
    [],
  ]);
  assert.deepEqual([r.trip, r.count], [false, 1]);
});

test('history B (...1797940634668-2) shortened: the claim after the review stops does not trip (four claims: the first two review claims stay open until the requeue)', (t) => {
  const r = claimRun(t, 'T-9', [
    ['draft-started', 'implement-done', 'draft-done', 'needs-review', 'draft-attempt'],
    ['review-started', 'advisory'],
    ['review-started', 'advisory'],
    ['review-started', 'advisory', 'blocked', { stage: 'requeued', note: 'manually requeued from blocked/', requeueFeedback: 'Carried to node wok on claude-sonnet-5-5 after the earlier attempts stopped; take a different approach.' }, 'operator-assigned'],
  ]);
  assert.deepEqual([r.trip, r.count], [false, 1]);
});

test('history C (...1797953575837-3) shortened: the third claim does not trip', (t) => {
  const r = claimRun(t, 'T-10', [
    ['draft-started', 'plan-done', 'implement-started', 'prerequisite-stop', 'blocked', 'draft-attempt', { stage: 'requeued', note: 'manually requeued from blocked/', requeueFeedback: 'Carried to node wok on claude-sonnet-5-5 after the earlier attempts stopped; take a different approach.' }, 'operator-assigned'],
    [],
    [],
  ]);
  assert.deepEqual([r.trip, r.count], [false, 2]);
});

test('history D (...1798007347032) shortened: the third claim does not trip', (t) => {
  const r = claimRun(t, 'T-11', [
    ['draft-started', 'plan-skip-named-change', 'orient-done', 'plan-done', 'advisory', 'implement-started', 'prerequisite-stop', 'blocked', 'draft-attempt', 'abandoned', { stage: 'requeued', note: 'manually requeued with feedback' }],
    ['draft-started', 'plan-skip-named-change', 'orient-done', 'plan-done', 'needs-clarification', 'draft-attempt', 'needs-clarification-resolved'],
    [],
  ]);
  assert.deepEqual([r.trip, r.count], [false, 1]);
});

test('three claims with no new history entries trip', (t) => {
  const r = claimRun(t, 'T-12', [[], [], []]);
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('three claims that each have only operator-assigned entries trip', (t) => {
  const r = claimRun(t, 'T-13', [['operator-assigned'], ['operator-assigned'], ['operator-assigned']]);
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('two claims after a guard block with no started entry still count, so the third trips', (t) => {
  const r = claimRun(t, 'T-14', [[GUARD_ENTRY], [], []]);
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('a review-started followed by the guard blocked entry does not count as finished', (t) => {
  const r = claimRun(t, 'T-15', [['review-started', GUARD_ENTRY], [], []]);
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('three rounds of draft-started, blocked, then an automatic requeue (detail only) trip at the third claim', (t) => {
  const round = ['draft-started', { stage: 'blocked', detail: 'budget-exhausted premature budget' }, { stage: 'requeued', detail: 'automatic requeue after budget-exhausted' }];
  const r = claimRun(t, 'T-16', [round, round, round]);
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('a node question (node-stop-received) then its answer resets the count', (t) => {
  const r = claimRun(t, 'T-40', [['draft-started', { stage: 'node-stop-received', detail: 'which branch to use?' }], ['needs-clarification-resolved'], []]);
  assert.deepEqual([r.trip, r.count], [false, 1]);
});

test('a node question with no answer still trips at the third claim', (t) => {
  const r = claimRun(t, 'T-41', [['draft-started', { stage: 'node-stop-received', detail: 'which branch to use?' }], [], []]);
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('the same node question answered again does not restart the count', (t) => {
  const stop = { stage: 'node-stop-received', detail: 'which branch to use?' };
  const r = claimRun(t, 'T-42', [[stop], ['needs-clarification-resolved'], [stop], ['needs-clarification-resolved'], []]);
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('a node-blocked entry between claims does not clear the earlier claims', (t) => {
  const r = claimRun(t, 'T-43', [['draft-started', { stage: 'node-blocked', detail: 'grimm' }], [], []]);
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('a needs-clarification stop then needs-clarification-resolved resets the count', (t) => {
  const r = claimRun(t, 'T-17', [['draft-started', 'needs-clarification'], ['needs-clarification-resolved'], []]);
  assert.deepEqual([r.trip, r.count], [false, 1]);
});

const carry = (model, stop) => ({ stage: 'requeued', note: 'manually requeued from blocked/', requeueFeedback: `${stop}\n\nCarried to node wok on ${model} after the earlier attempts stopped; take a different approach.` });

test('the same automatic carry each round (real loop of 2026-12-22, ...1797857049456) trips, though every stop reads differently', (t) => {
  const round = (n) => ['draft-started', { stage: 'blocked', detail: `stop ${n}` }, carry('claude-sonnet-5-5', `stop ${n}`)];
  const r = claimRun(t, 'T-19', [round(1), round(2), round(3), []]);
  assert.equal(r.trip, true);
});

test('a carry on another model after a stop is a new try', (t) => {
  const r = claimRun(t, 'T-20', [['draft-started', 'blocked', carry('claude-sonnet-5-5', 'a')], ['draft-started', 'blocked', carry('claude-opus-5-5', 'b')], []]);
  assert.deepEqual([r.trip, r.count], [false, 1]);
});

test('a requeue through the route with no words never resets the count', (t) => {
  const round = ['draft-started', 'blocked', { stage: 'requeued', note: 'manually requeued from blocked/' }];
  assert.deepEqual([claimRun(t, 'T-21', [round, round, []]).trip], [true]);
});

test('a corrected text after a stop is a new try; the same correction again, or one with no reason, is not', (t) => {
  const round = (reason) => ['draft-started', 'blocked', { stage: 'amended', reason }];
  const fresh = claimRun(t, 'T-32', [round('names the real file'), round('carries the tested patch'), []]);
  assert.deepEqual([fresh.trip, fresh.count], [false, 1]);
  assert.equal(claimRun(t, 'T-33', [round('same words'), round('same words'), round('same words'), []]).trip, true);
  assert.equal(claimRun(t, 'T-34', [round(undefined), round(undefined), []]).trip, true);
});

test('a manager that rewrites a stopped task again and again, with new words each time, still trips; its first rewrite and an operator after it do not', (t) => {
  const manager = (reason) => ['draft-started', 'blocked', 'manager-action-rewrite-old', 'requeued', { stage: 'amended', reason }];
  const operator = (reason) => ['draft-started', 'blocked', { stage: 'amended', reason }];
  assert.equal(claimRun(t, 'T-35', [manager('one'), manager('two'), manager('three'), []]).trip, true);
  assert.deepEqual([claimRun(t, 'T-36', [['draft-started', 'blocked'], manager('one'), []])].map((r) => [r.trip, r.count]), [[false, 1]]);
  assert.equal(claimRun(t, 'T-37', [manager('one'), manager('two'), operator('three'), []]).trip, false);
  for (const failed of ['manager-action-refused', 'manager-action-error']) {
    const tried = ['draft-started', 'blocked', 'manager-action-rewrite-old', failed, { stage: 'amended', reason: `words after ${failed}` }];
    assert.equal(claimRun(t, `T-38-${failed}`, [manager('one'), manager('two'), tried, []]).trip, false, 'a rewrite that failed does not mark the next correction as a manager one');
  }
});

test('the same question answered again and again trips; a new question does not', (t) => {
  const ask = (q) => ['draft-started', { stage: 'needs-clarification', detail: q }, 'needs-clarification-resolved'];
  assert.equal(claimRun(t, 'T-22', [ask('which file?'), ask('which file?'), ask('which file?'), []]).trip, true);
  assert.equal(claimRun(t, 'T-23', [ask('which file?'), ask('which name?'), ask('which folder?'), []]).trip, false);
});

test('a failed claim then a claim with script-handler-done: the third claim proceeds', (t) => {
  const r = claimRun(t, 'T-30', [['draft-started', 'script-handler-failed'], ['draft-started', 'script-handler-done'], []]);
  assert.deepEqual([r.trip, r.count], [false, 2]);
});

test('three claims that each end in script-handler-failed still trip at the limit', (t) => {
  const r = claimRun(t, 'T-31', [['draft-started', 'script-handler-failed'], ['draft-started', 'script-handler-failed'], ['draft-started', 'script-handler-failed']]);
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('words used before the window are not new', (t) => {
  const { pipelineDir, id } = setup(t, 'T-24');
  const file = path.join(pipelineDir, 'queue', 'pending', `${id}.json`);
  const at = (m) => new Date(T0 + m * MIN).toISOString();
  const same = { stage: 'requeued', note: 'manually requeued from blocked/', requeueFeedback: 'try again' };
  fs.writeFileSync(file, JSON.stringify({ taskId: id, status: 'pending', history: [{ ...same, at: at(-60) }, { stage: 'blocked', at: at(1) }, { ...same, at: at(2) }] }));
  noteClaim(id, { pipelineDir, env: {}, now: T0 });
  noteClaim(id, { pipelineDir, env: {}, now: T0 + 3 * MIN });
  assert.equal(noteClaim(id, { pipelineDir, env: {}, now: T0 + 5 * MIN }).trip, true);
});

test('a requeued entry with the manual note but no stop before it does not reset the count', (t) => {
  const r = claimRun(t, 'T-18', [['draft-started', { stage: 'requeued', note: 'manually requeued from blocked/', requeueFeedback: 'try the other file' }], [], []]);
  assert.deepEqual([r.trip, r.count], [true, 3]);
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

test('a requeue whose note is not the manual route is not a new try', (t) => {
  const r = claimRun(t, 'T-40', [
    ['draft-started', 'blocked', { stage: 'requeued', note: 'automatic requeue', requeueFeedback: 'Carried to node wok on claude-sonnet-5-5' }],
    ['draft-started', 'blocked', { stage: 'requeued', note: 'automatic requeue', requeueFeedback: 'Carried to node wok on claude-opus-5-5' }],
    [],
  ]);
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('a manual-route note on a non-requeue entry is not a new try', (t) => {
  const r = claimRun(t, 'T-41', [
    ['draft-started', 'blocked', { stage: 'draft-attempt', note: 'manually requeued from blocked/', requeueFeedback: 'Carried to node wok on claude-sonnet-5-5' }],
    ['draft-started', 'blocked'],
    [],
  ]);
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('a draft-done on a record with no implementResponse finishes nothing: three claims trip', (t) => {
  const pipelineDir = withRecord(t, 'T-42', { history: [{ stage: 'draft-done', at: atMs(T0 + 1000) }] });
  noteClaim('T-42', { pipelineDir, env: {}, now: T0 });
  noteClaim('T-42', { pipelineDir, env: {}, now: T0 + MIN });
  const r = noteClaim('T-42', { pipelineDir, env: {}, now: T0 + 2 * MIN });
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('a negative window falls back to the default 15 minutes', (t) => {
  const { pipelineDir, id } = setup(t, 'T-44');
  const env = { AGENT_MANAGER_CLAIM_REPEAT_WINDOW_MIN: '-5' };
  noteClaim(id, { pipelineDir, env, now: T0 });
  noteClaim(id, { pipelineDir, env, now: T0 + MIN });
  const r = noteClaim(id, { pipelineDir, env, now: T0 + 2 * MIN });
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('a sweep approval with no review-started before it does not finish a claim: three claims trip', (t) => {
  const pipelineDir = withRecord(t, 'T-45', { implementResponse: 'a real draft', history: [{ stage: 'approved', at: atMs(T0 + 1000) }] });
  noteClaim('T-45', { pipelineDir, env: {}, now: T0 });
  noteClaim('T-45', { pipelineDir, env: {}, now: T0 + MIN });
  const r = noteClaim('T-45', { pipelineDir, env: {}, now: T0 + 2 * MIN });
  assert.deepEqual([r.trip, r.count], [true, 3]);
});

test('the same manually requeued carry on the same model twice is one try: the count does not grow on the second', (t) => {
  const r = claimRun(t, 'T-46', [
    ['draft-started', 'blocked', carry('claude-sonnet-5-5', 'a')],
    ['draft-started', 'blocked', carry('claude-sonnet-5-5', 'b')],
    [],
  ]);
  assert.deepEqual([r.trip, r.count], [false, 2]);
});

test('an unreadable task record counts every claim, as before', (t) => {
  const id = 'T-7';
  const pipelineDir = withRecord(t, id, '{not json');
  noteClaim(id, { pipelineDir, env: {}, now: T0 });
  noteClaim(id, { pipelineDir, env: {}, now: T0 + MIN });
  assert.equal(noteClaim(id, { pipelineDir, env: {}, now: T0 + 2 * MIN }).trip, true);
});

const { endedInReviewedDraft } = require('./claim-repeat-guard');

test('endedInReviewedDraft: a finished verdict at or after the claim counts, split draft included', () => {
  const stamp = Date.parse('2026-12-05T08:00:00Z');
  for (const stage of ['approved', 'needs-work', 'blocked']) {
    const rec = { history: [{ stage: 'review-started', at: '2026-12-05T08:00:01Z' }, { stage, at: '2026-12-05T08:00:02Z' }] };
    assert.equal(endedInReviewedDraft(rec, stamp), true);
    assert.equal(endedInReviewedDraft({ ...rec, implementResponse: '' }, stamp), true);
  }
});

test('endedInReviewedDraft: guard entries, earlier claims, empty history and non-verdicts do not count', () => {
  const stamp = Date.parse('2026-12-05T08:10:00Z');
  assert.equal(endedInReviewedDraft({ history: [{ stage: 'blocked', at: '2026-12-05T08:11:00Z', detail: 'x (claim-repeat-guard)' }] }, stamp), false);
  assert.equal(endedInReviewedDraft({ history: [{ stage: 'approved', at: '2026-12-05T08:05:00Z' }] }, stamp), false);
  assert.equal(endedInReviewedDraft({ history: [] }, stamp), false);
  assert.equal(endedInReviewedDraft({}, stamp), false);
  assert.equal(endedInReviewedDraft({ history: [{ stage: 'draft-done', at: '2026-12-05T08:11:00Z' }] }, stamp), false);
});

test('a release or result record resets the count: the claim after it is the first', (t) => {
  for (const stage of ['released', 'result']) {
    const id = `T-RESET-${stage}`;
    const pipelineDir = withRecord(t, id, { implementResponse: '', history: [{ stage, at: atMs(T0 + MIN + 500) }] });
    noteClaim(id, { pipelineDir, env: {}, now: T0 });
    noteClaim(id, { pipelineDir, env: {}, now: T0 + MIN });
    const r = noteClaim(id, { pipelineDir, env: {}, now: T0 + 2 * MIN });
    assert.deepEqual([r.trip, r.count], [false, 1], stage);
  }
});

test('a changed task text after two claims starts a new count: the claim on the new text is the first', (t) => {
  const r = claimRun(t, 'T-51', [['draft-started', 'blocked', { stage: 'amended', reason: 'the new text' }], []]);
  assert.deepEqual([r.trip, r.count], [false, 1]);
});

test('the guard own blocked entry, even after a review-started and an approval, does not finish a claim: three claims trip', (t) => {
  const guardApproved = { stage: 'approved', detail: 'claim-repeat-guard: claim fixture-claim had no result (3 claims in 15 min)' };
  const r = claimRun(t, 'T-52', [['review-started', guardApproved], [], []]);
  assert.deepEqual([r.trip, r.count], [true, 3]);
});
