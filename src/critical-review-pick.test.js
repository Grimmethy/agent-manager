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
