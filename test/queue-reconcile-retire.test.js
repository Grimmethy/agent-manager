'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { QUEUE_STATES } = require('../src/task-anywhere');
const { copiesOfWithLanes, planRetirements, sweepDuplicates, PROGRESS_RANK } = require('../src/queue-reconcile');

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
