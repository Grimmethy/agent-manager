'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { absentPremiseRetireVerdict } = require('./absent-premise-retire.js');

const goodFlag = { reason: 'invalid-premise', disposition: 'retire', confidence: 'high', confidenceSource: 'deterministic-rule' };

function mkTask(text, flag = goodFlag) {
  return { id: 'T1', title: 't', promptContext: { rawText: text }, stalenessFlag: flag };
}

function mkDeps(existing = [], tracked = []) {
  return { existsInRepo: (p) => existing.includes(p), trackedBasenames: tracked };
}

test('create-target absent path gives retire:false with create-target and is never checked', () => {
  const calls = [];
  const deps = { existsInRepo: (p) => { calls.push(p); return false; }, trackedBasenames: [] };
  const r = absentPremiseRetireVerdict(mkTask('create `src/new-thing.js` and update the notes'), deps);
  assert.deepEqual(r, { retire: false, reason: 'create-target', checkedPaths: [] });
  assert.deepEqual(calls, []);
});

test('all paths absent with high retire gives retire:true', () => {
  const r = absentPremiseRetireVerdict(mkTask('fix `src/gone.js` and `lib/old.ts`'), mkDeps([], ['other.txt']));
  assert.deepEqual(r, { retire: true, reason: 'invalid-premise', checkedPaths: ['src/gone.js', 'lib/old.ts'] });
});

test('empty path list declines with no-named-paths', () => {
  const r = absentPremiseRetireVerdict(mkTask('no paths in this text at all'), mkDeps());
  assert.equal(r.retire, false);
  assert.equal(r.reason, 'no-named-paths');
});

test('same-basename tracked file gives possible-rename', () => {
  const r = absentPremiseRetireVerdict(mkTask('fix `src/gone.js`'), mkDeps([], ['gone.js']));
  assert.deepEqual(r, { retire: false, reason: 'possible-rename', checkedPaths: ['src/gone.js'] });
});

test('unresolvable root gives project-root-unresolved', () => {
  const task = mkTask('fix `a/b.js`');
  const r1 = absentPremiseRetireVerdict(task, {});
  assert.deepEqual(r1, { retire: false, reason: 'project-root-unresolved', checkedPaths: [] });
  const r2 = absentPremiseRetireVerdict(task, undefined);
  assert.equal(r2.retire, false);
  assert.equal(r2.reason, 'project-root-unresolved');
});

test('mixed existing and absent paths decline with premise-present', () => {
  const r = absentPremiseRetireVerdict(mkTask('fix `src/here.js` and `src/gone.js`'), mkDeps(['src/here.js']));
  assert.equal(r.retire, false);
  assert.equal(r.reason, 'premise-present');
});

test('non-high or non-invalid-premise flag declines with flag-not-eligible', () => {
  const medium = { ...goodFlag, confidence: 'medium' };
  const r = absentPremiseRetireVerdict(mkTask('fix `src/gone.js`', medium), mkDeps());
  assert.equal(r.reason, 'flag-not-eligible');
});

test('every return has exactly retire, reason and checkedPaths, and is repeatable and non-mutating', () => {
  const task = mkTask('fix `src/gone.js`');
  const deps = mkDeps([], ['x.txt']);
  const before = JSON.stringify(task);
  const a = absentPremiseRetireVerdict(task, deps);
  const b = absentPremiseRetireVerdict(task, deps);
  assert.deepEqual(Object.keys(a).sort(), ['checkedPaths', 'reason', 'retire']);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(task), before);
});
