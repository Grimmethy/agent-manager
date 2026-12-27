'use strict';
require('./test-tmp-cleanup');

// Run: node --test src/critical-review-pick.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pickCriticalReview } = require('./critical-review-pick.js');
const { unclaimedReviews } = require('./review-unclaimed.js');

function project(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'queue', 'review'), { recursive: true });
  return dir;
}
function put(dir, id, body = {}, ageS = 0) {
  const f = path.join(dir, 'queue', 'review', `${id}.json`);
  fs.writeFileSync(f, JSON.stringify({ id, ...body }));
  const t = new Date(Date.now() - ageS * 1000);
  fs.utimesSync(f, t, t);
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crit-pick-'));
  const home = project(root, 'home');
  const other = project(root, 'other');
  const inst = path.join(root, 'instances');
  fs.mkdirSync(inst);
  return { root, home, other, inst, projects: [{ pipelineDir: other }] };
}

test('a critical task of another project is picked', () => {
  const s = setup();
  put(s.other, 't1');
  const pick = pickCriticalReview(s.home, s.inst, { list: [{ type: 'task', id: 't1' }], projects: s.projects });
  assert.deepEqual({ p: pick.pipelineDir, n: pick.name }, { p: s.other, n: 't1.json' });
});

test('a non-critical item is ignored', () => {
  const s = setup();
  put(s.other, 't2');
  assert.equal(pickCriticalReview(s.home, s.inst, { list: [{ type: 'task', id: 't1' }], projects: s.projects }), null);
});

test('a piece of a listed task, a piece of a listed feature and a chain step are critical', () => {
  const s = setup();
  put(s.other, 'p1', { hubPieceOf: 't1' });
  assert.equal(pickCriticalReview(s.home, s.inst, { list: [{ type: 'task', id: 't1' }], projects: s.projects }).name, 'p1.json');
  fs.rmSync(path.join(s.other, 'queue', 'review', 'p1.json'));
  put(s.other, 'f1', { featureSlug: 'feat-a' });
  assert.equal(pickCriticalReview(s.home, s.inst, { list: [{ type: 'feature', id: 'feat-a' }], projects: s.projects }).name, 'f1.json');
  fs.rmSync(path.join(s.other, 'queue', 'review', 'f1.json'));
  put(s.other, 'c2', { parentHub: 't1' });
  assert.equal(pickCriticalReview(s.home, s.inst, { list: [{ type: 'task', id: 't1' }], projects: s.projects }).name, 'c2.json');
});

test('an item with a live claim is skipped', () => {
  const s = setup();
  put(s.other, 't1');
  const d = path.join(s.inst, 'review-claims', 't1.json.d');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'owner'), `${process.pid} reviewer`);
  assert.equal(pickCriticalReview(s.home, s.inst, { list: [{ type: 'task', id: 't1' }], projects: s.projects }), null);
});

test('the oldest critical item across projects is chosen', () => {
  const s = setup();
  const third = project(s.root, 'third');
  put(s.other, 'a1', { hubPieceOf: 't1' }, 10);
  put(third, 'b1', { hubPieceOf: 't1' }, 100);
  const pick = pickCriticalReview(s.home, s.inst, { list: [{ type: 'task', id: 't1' }], projects: [{ pipelineDir: s.other }, { pipelineDir: third }] });
  assert.equal(pick.pipelineDir, third);
});

test('an empty critical list picks nothing, and unclaimedReviews without a filter is unchanged', () => {
  const s = setup();
  put(s.other, 't1');
  assert.equal(pickCriticalReview(s.home, s.inst, { list: [], projects: s.projects }), null);
  assert.deepEqual(unclaimedReviews(s.other, s.inst), ['t1.json']);
});

test('with no critical review, a repair whose blocks names a critical feature is picked over an older premium review', () => {
  const s = setup();
  const third = project(s.root, 'third');
  put(s.other, 'rep1', { blocks: ['feat-a'] }, 10);
  put(third, 'old1', {}, 100);
  const pick = pickCriticalReview(s.home, s.inst, { list: [{ type: 'feature', id: 'feat-a' }], projects: [{ pipelineDir: s.other }, { pipelineDir: third }] });
  assert.deepEqual({ p: pick.pipelineDir, n: pick.name }, { p: s.other, n: 'rep1.json' });
});

test('a critical review newer than the repair is picked first', () => {
  const s = setup();
  const third = project(s.root, 'third');
  put(s.other, 'rep1', { blocks: ['feat-a'] }, 100);
  put(third, 'c1', { featureSlug: 'feat-a' }, 10);
  const pick = pickCriticalReview(s.home, s.inst, { list: [{ type: 'feature', id: 'feat-a' }], projects: [{ pipelineDir: s.other }, { pipelineDir: third }] });
  assert.deepEqual({ p: pick.pipelineDir, n: pick.name }, { p: third, n: 'c1.json' });
});

test('a repair claimed by a live reviewer is not picked', () => {
  const s = setup();
  put(s.other, 'rep1', { blocks: ['feat-a'] }, 10);
  const d = path.join(s.inst, 'review-claims', 'rep1.json.d');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'owner'), `${process.pid} reviewer`);
  assert.equal(pickCriticalReview(s.home, s.inst, { list: [{ type: 'feature', id: 'feat-a' }], projects: s.projects }), null);
});

test('blocks naming an id not on the list, or given as plain text, picks nothing', () => {
  const s = setup();
  put(s.other, 'rep1', { blocks: ['nope'] }, 10);
  assert.equal(pickCriticalReview(s.home, s.inst, { list: [{ type: 'feature', id: 'feat-a' }], projects: s.projects }), null);
  fs.rmSync(path.join(s.other, 'queue', 'review', 'rep1.json'));
  put(s.other, 'rep2', { blocks: 'feat-a' }, 10);
  assert.equal(pickCriticalReview(s.home, s.inst, { list: [{ type: 'feature', id: 'feat-a' }], projects: s.projects }), null);
});

test('a non-list or non-string blocks value does not throw and picks nothing', () => {
  const s = setup();
  put(s.other, 'rep1', { blocks: { x: 1 } }, 10);
  put(s.other, 'rep2', { blocks: null }, 10);
  put(s.other, 'rep3', { blocks: [42, null] }, 10);
  assert.doesNotThrow(() => {
    assert.equal(pickCriticalReview(s.home, s.inst, { list: [{ type: 'feature', id: 'feat-a' }], projects: s.projects }), null);
  });
});

test('premium option picks the oldest premium review across projects; without it nothing is picked', () => {
  const s = setup();
  const third = project(s.root, 'third');
  put(s.other, 'p-new', { premiumPriority: true }, 10);
  put(third, 'p-old', { premiumPriority: true }, 100);
  const projects = [{ pipelineDir: s.other }, { pipelineDir: third }];
  const pick = pickCriticalReview(s.home, s.inst, { list: [{ type: 'feature', id: 'feat-a' }], projects, premium: true });
  assert.deepEqual({ p: pick.pipelineDir, n: pick.name }, { p: third, n: 'p-old.json' });
  assert.equal(pickCriticalReview(s.home, s.inst, { list: [{ type: 'feature', id: 'feat-a' }], projects }), null);
});

test('a critical review elsewhere beats an older premium review', () => {
  const s = setup();
  const third = project(s.root, 'third');
  put(s.other, 'p1', { premiumPriority: true }, 100);
  put(third, 'c1', { hubPieceOf: 't1' }, 10);
  const pick = pickCriticalReview(s.home, s.inst, { list: [{ type: 'task', id: 't1' }], projects: [{ pipelineDir: s.other }, { pipelineDir: third }], premium: true });
  assert.deepEqual({ p: pick.pipelineDir, n: pick.name }, { p: third, n: 'c1.json' });
});

test('a repair unblocking a critical item beats an older premium review', () => {
  const s = setup();
  const third = project(s.root, 'third');
  put(s.other, 'rep1', { blocks: ['feat-a'] }, 10);
  put(third, 'p1', { premiumPriority: true }, 100);
  const pick = pickCriticalReview(s.home, s.inst, { list: [{ type: 'feature', id: 'feat-a' }], projects: [{ pipelineDir: s.other }, { pipelineDir: third }], premium: true });
  assert.deepEqual({ p: pick.pipelineDir, n: pick.name }, { p: s.other, n: 'rep1.json' });
});

test('a claimed premium review is never picked', () => {
  const s = setup();
  put(s.other, 'p1', { premiumPriority: true }, 10);
  const d = path.join(s.inst, 'review-claims', 'p1.json.d');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'owner'), `${process.pid} reviewer`);
  assert.equal(pickCriticalReview(s.home, s.inst, { list: [{ type: 'feature', id: 'feat-a' }], projects: s.projects, premium: true }), null);
});
