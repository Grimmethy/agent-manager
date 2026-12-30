'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { QUEUE_STATES } = require('../src/task-anywhere');
const { copiesOfWithLanes, planRetirements, sweepDuplicates, retireCopy, PROGRESS_RANK } = require('../src/queue-reconcile');

const BASE = 1700000000;

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qr-retire-'));
}

function put(root, rel, mtimeSec) {
  const p = path.join(root, 'queue', rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ id: path.basename(p, '.json') }));
  if (mtimeSec !== undefined) fs.utimesSync(p, mtimeSec, mtimeSec);
  return p;
}

function failingReaddir(badDir) {
  return (dir, o) => {
    if (dir === badDir) {
      const e = new Error('EACCES: permission denied');
      e.code = 'EACCES';
      throw e;
    }
    return fs.readdirSync(dir, o);
  };
}

function snapshot(root) {
  const out = [];
  const walk = (dir) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) walk(p);
      else out.push(`${p}:${fs.statSync(p).mtimeMs}`);
    }
  };
  walk(path.join(root, 'queue'));
  return out.sort();
}

function writeInst(root, lane, obj) {
  const dir = path.join(root, 'instances');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${lane}.json`), JSON.stringify(obj));
}

function recorder() {
  const events = [];
  const fn = (task, stage, detail) => {
    const e = { stage, detail };
    events.push(e);
    return e;
  };
  return { events, fn };
}

test('retireCopy: pending copy with a live drafting copy in an active lane is archived byte-identical, source removed after verification, one copy-retired event', () => {
  const root = makeRoot();
  const pending = put(root, 'pending/R1.json', BASE);
  const drafting = put(root, 'drafting/lane-b/R1.json', BASE + 1000);
  writeInst(root, 'lane-b', { status: 'working', currentTaskId: 'R1' });
  const pendingBytes = fs.readFileSync(pending);
  const draftingBytes = fs.readFileSync(drafting);
  const rec = recorder();
  const res = retireCopy(root, 'R1', { state: 'pending', lane: null }, { appendHistoryEvent: rec.fn });
  assert.equal(res.action, 'retired');
  const archived = path.join(root, 'queue', 'done', '_archived_no_action', 'R1.json');
  assert.ok(fs.readFileSync(archived).equals(pendingBytes));
  assert.equal(fs.existsSync(pending), false);
  assert.ok(fs.readFileSync(drafting).equals(draftingBytes));
  assert.deepEqual(rec.events.map((e) => e.stage), ['copy-retired']);
  const counter = JSON.parse(fs.readFileSync(path.join(root, 'queue', 'retire-counter.json'), 'utf8'));
  assert.equal(counter.retired, 1);
});

test('retireCopy: a drafting candidate in an active lane is refused with lane-active and recorded as copy-retire-skipped', () => {
  const root = makeRoot();
  const drafting = put(root, 'drafting/lane-b/R2.json', BASE);
  put(root, 'review/lane-a/R2.json', BASE + 1000);
  writeInst(root, 'lane-a', { status: 'idle', currentTaskId: null });
  writeInst(root, 'lane-b', { status: 'working', currentTaskId: 'R2' });
  const before = fs.readFileSync(drafting);
  const rec = recorder();
  const res = retireCopy(root, 'R2', { state: 'drafting', lane: 'lane-b' }, { appendHistoryEvent: rec.fn });
  assert.equal(res.action, 'skipped');
  assert.equal(res.reason, 'lane-active');
  assert.ok(fs.readFileSync(drafting).equals(before));
  assert.deepEqual(rec.events.map((e) => e.stage), ['copy-retire-skipped']);
  assert.ok(rec.events[0].detail.includes('reason=lane-active'));
});

test('retireCopy: a review copy is kept, refused with is-kept, and left untouched', () => {
  const root = makeRoot();
  const review = put(root, 'review/lane-a/R3.json', BASE);
  put(root, 'pending/R3.json', BASE + 1000);
  const before = fs.readFileSync(review);
  const rec = recorder();
  const res = retireCopy(root, 'R3', { state: 'review', lane: 'lane-a' }, { appendHistoryEvent: rec.fn });
  assert.equal(res.action, 'skipped');
  assert.equal(res.reason, 'is-kept');
  assert.ok(fs.readFileSync(review).equals(before));
  assert.deepEqual(rec.events.map((e) => e.stage), ['copy-retire-skipped']);
  assert.ok(rec.events[0].detail.includes('reason=is-kept'));
});

test('copiesOfWithLanes counts a copy in a review lane subfolder with lane set', () => {
  const root = makeRoot();
  const p = put(root, 'review/lane-a/T1.json', BASE);
  const copies = copiesOfWithLanes(root, 'T1');
  assert.equal(copies.length, 1);
  assert.equal(copies[0].state, 'review');
  assert.equal(copies[0].lane, 'lane-a');
  assert.equal(copies[0].path, p);
});

test('a review copy with an older mtime is kept over a newer pending copy', () => {
  const root = makeRoot();
  const review = put(root, 'review/lane-a/T2.json', BASE);
  const pending = put(root, 'pending/T2.json', BASE + 1000);
  const plan = planRetirements(copiesOfWithLanes(root, 'T2'));
  assert.equal(plan.ambiguous, false);
  assert.equal(plan.kept.path, review);
  assert.deepEqual(plan.stale.map((c) => c.path), [pending]);
});

test('an unknown state makes the id ambiguous with no stale entries', () => {
  const root = makeRoot();
  put(root, 'approved/T3.json', BASE);
  put(root, 'pending/T3.json', BASE + 5);
  const plan = planRetirements(copiesOfWithLanes(root, 'T3'));
  assert.equal(plan.ambiguous, true);
  assert.equal(plan.reason, 'unranked-state');
  assert.equal(plan.kept, null);
  assert.deepEqual(plan.stale, []);
});

test('a rank tie makes the id ambiguous with no stale entries', () => {
  const root = makeRoot();
  put(root, 'review/lane-a/T4.json', BASE);
  put(root, 'review/lane-b/T4.json', BASE + 5);
  const plan = planRetirements(copiesOfWithLanes(root, 'T4'));
  assert.equal(plan.ambiguous, true);
  assert.equal(plan.reason, 'rank-tie');
  assert.deepEqual(plan.stale, []);
});

test('an unreadable lane folder makes a flat copy ambiguous and the sweep incomplete', () => {
  const root = makeRoot();
  put(root, 'pending/T5.json', BASE);
  put(root, 'review/lane-a/T5.json', BASE + 5);
  const badDir = path.join(root, 'queue', 'review', 'lane-a');
  const readdir = failingReaddir(badDir);
  const plan = planRetirements(copiesOfWithLanes(root, 'T5', { readdir }));
  assert.equal(plan.ambiguous, true);
  assert.equal(plan.reason, 'read-error');
  assert.deepEqual(plan.stale, []);
  const sweep = sweepDuplicates(root, { readdir });
  assert.equal(sweep.complete, false);
  assert.deepEqual(sweep.unreadable.map((u) => u.path), [badDir]);
  const rec = sweep.records.find((r) => r.id === 'T5');
  assert.ok(rec, 'T5 must be named by the sweep');
  assert.equal(rec.decision.ambiguous, true);
});

test('sweepDuplicates lists only two-copy ids and changes nothing on disk', () => {
  const root = makeRoot();
  put(root, 'pending/T6.json', BASE);
  put(root, 'review/lane-a/T6.json', BASE + 5);
  put(root, 'pending/T7.json', BASE);
  const before = snapshot(root);
  const sweep = sweepDuplicates(root);
  assert.equal(sweep.complete, true);
  assert.deepEqual(sweep.unreadable, []);
  assert.deepEqual(sweep.records.map((r) => r.id), ['T6']);
  assert.deepEqual(snapshot(root), before);
});

test('PROGRESS_RANK ranks only pending and review among real queue folders', () => {
  assert.deepEqual(
    Object.keys(PROGRESS_RANK).filter((s) => QUEUE_STATES.includes(s)).sort(),
    ['pending', 'review'],
  );
  assert.equal(QUEUE_STATES.includes('adhoc'), false);
  assert.equal(QUEUE_STATES.includes('drafting'), false);
});

function recorder() {
  const events = [];
  const fn = (task, stage, detail) => {
    events.push({ id: task.id, stage, detail });
    return { stage, detail };
  };
  return { events, fn };
}

function writeInstance(root, lane, body) {
  const dir = path.join(root, 'instances');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${lane}.json`), JSON.stringify(body));
}

function archiveOf(root, id) {
  return path.join(root, 'queue', 'done', '_archived_no_action', `${id}.json`);
}

function counterOf(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'queue', 'retire-counter.json'), 'utf8'));
}

function retireOpts(root, rec) {
  return { instancesDir: path.join(root, 'instances'), appendHistoryEvent: rec.fn };
}

test('retireCopy archives a pending copy superseded by a live drafting copy, byte-identical, and records copy-retired', () => {
  const root = makeRoot();
  const pending = put(root, 'pending/A1.json', BASE);
  const drafting = put(root, 'drafting/lane-a/A1.json', BASE + 5);
  writeInstance(root, 'lane-a', { status: 'working', currentTaskId: 'A1' });
  writeInstance(root, 'lane-b', { status: 'idle', currentTaskId: null });
  const bytes = fs.readFileSync(pending);
  const draftBytes = fs.readFileSync(drafting);
  const rec = recorder();
  const res = retireCopy(root, 'A1', { state: 'pending', lane: null }, retireOpts(root, rec));
  assert.equal(res.action, 'retired');
  assert.deepEqual(fs.readFileSync(archiveOf(root, 'A1')), bytes);
  assert.equal(fs.existsSync(pending), false);
  assert.deepEqual(fs.readFileSync(drafting), draftBytes);
  assert.deepEqual(rec.events.map((e) => e.stage), ['copy-retired']);
  assert.equal(counterOf(root).retired, 1);
});

test('retireCopy refuses a drafting copy whose lane is working on it with lane-active, and records copy-retire-skipped', () => {
  const root = makeRoot();
  const drafting = put(root, 'drafting/lane-a/A2.json', BASE);
  put(root, 'review/lane-b/A2.json', BASE + 5);
  writeInstance(root, 'lane-a', { status: 'working', currentTaskId: 'A2' });
  writeInstance(root, 'lane-b', { status: 'idle', currentTaskId: null });
  const bytes = fs.readFileSync(drafting);
  const rec = recorder();
  const res = retireCopy(root, 'A2', { state: 'drafting', lane: 'lane-a' }, retireOpts(root, rec));
  assert.equal(res.action, 'skipped');
  assert.equal(res.reason, 'lane-active');
  assert.deepEqual(fs.readFileSync(drafting), bytes);
  assert.deepEqual(rec.events.map((e) => e.stage), ['copy-retire-skipped']);
  assert.match(rec.events[0].detail, /reason=lane-active/);
  assert.equal(counterOf(root).skipped, 1);
});

test('retireCopy keeps a review copy: refused with is-kept, file untouched, one skip recorded', () => {
  const root = makeRoot();
  const review = put(root, 'review/lane-a/A3.json', BASE);
  put(root, 'pending/A3.json', BASE + 1000);
  const bytes = fs.readFileSync(review);
  const rec = recorder();
  const res = retireCopy(root, 'A3', { state: 'review', lane: 'lane-a' }, retireOpts(root, rec));
  assert.equal(res.reason, 'is-kept');
  assert.deepEqual(fs.readFileSync(review), bytes);
  assert.deepEqual(rec.events.map((e) => e.stage), ['copy-retire-skipped']);
});

test('retireCopy refuses an ambiguous id (unranked state) and leaves the copy in place', () => {
  const root = makeRoot();
  const pending = put(root, 'pending/A5.json', BASE + 5);
  put(root, 'approved/A5.json', BASE);
  const rec = recorder();
  const res = retireCopy(root, 'A5', { state: 'pending', lane: null }, retireOpts(root, rec));
  assert.equal(res.reason, 'ambiguous');
  assert.equal(fs.existsSync(pending), true);
  assert.deepEqual(rec.events.map((e) => e.stage), ['copy-retire-skipped']);
});

test('retireCopy refuses when the archive path already exists and never overwrites it', () => {
  const root = makeRoot();
  const pending = put(root, 'pending/A6.json', BASE);
  put(root, 'review/lane-a/A6.json', BASE + 5);
  fs.mkdirSync(path.dirname(archiveOf(root, 'A6')), { recursive: true });
  fs.writeFileSync(archiveOf(root, 'A6'), 'prior');
  const bytes = fs.readFileSync(pending);
  const rec = recorder();
  const res = retireCopy(root, 'A6', { state: 'pending', lane: null }, retireOpts(root, rec));
  assert.equal(res.reason, 'archive-exists');
  assert.deepEqual(fs.readFileSync(pending), bytes);
  assert.equal(fs.readFileSync(archiveOf(root, 'A6'), 'utf8'), 'prior');
  assert.deepEqual(rec.events.map((e) => e.stage), ['copy-retire-skipped']);
});

test('retireCopy refuses a target that is not among the copies (lookup-failed)', () => {
  const root = makeRoot();
  const pending = put(root, 'pending/A7.json', BASE);
  put(root, 'review/lane-a/A7.json', BASE + 5);
  const rec = recorder();
  const res = retireCopy(root, 'A7', { state: 'adhoc', lane: null }, retireOpts(root, rec));
  assert.equal(res.reason, 'lookup-failed');
  assert.equal(fs.existsSync(pending), true);
  assert.deepEqual(rec.events.map((e) => e.stage), ['copy-retire-skipped']);
});

test('retireCopy adds a retired outcome to a prior counter: retired 5 becomes 6, skipped stays 2', () => {
  const root = makeRoot();
  put(root, 'pending/B1.json', BASE);
  put(root, 'drafting/lane-a/B1.json', BASE + 5);
  writeInstance(root, 'lane-a', { status: 'working', currentTaskId: 'B1' });
  fs.writeFileSync(path.join(root, 'queue', 'retire-counter.json'), JSON.stringify({ retired: 5, skipped: 2 }));
  const res = retireCopy(root, 'B1', { state: 'pending', lane: null }, retireOpts(root, recorder()));
  assert.equal(res.action, 'retired');
  assert.equal(counterOf(root).retired, 6);
  assert.equal(counterOf(root).skipped, 2);
});

test('retireCopy adds a skipped outcome to a prior counter: skipped 2 becomes 3, retired stays 5', () => {
  const root = makeRoot();
  put(root, 'drafting/lane-a/B2.json', BASE);
  put(root, 'review/lane-b/B2.json', BASE + 5);
  writeInstance(root, 'lane-a', { status: 'working', currentTaskId: 'B2' });
  writeInstance(root, 'lane-b', { status: 'idle', currentTaskId: null });
  fs.writeFileSync(path.join(root, 'queue', 'retire-counter.json'), JSON.stringify({ retired: 5, skipped: 2 }));
  const res = retireCopy(root, 'B2', { state: 'drafting', lane: 'lane-a' }, retireOpts(root, recorder()));
  assert.equal(res.action, 'skipped');
  assert.equal(counterOf(root).retired, 5);
  assert.equal(counterOf(root).skipped, 3);
});

test('retireCopy refuses a lone copy and leaves it in place', () => {
  const root = makeRoot();
  const pending = put(root, 'pending/A8.json', BASE);
  const rec = recorder();
  const res = retireCopy(root, 'A8', { state: 'pending', lane: null }, retireOpts(root, rec));
  assert.equal(res.action, 'skipped');
  assert.equal(fs.existsSync(pending), true);
  assert.deepEqual(rec.events.map((e) => e.stage), ['copy-retire-skipped']);
});
