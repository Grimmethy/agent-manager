'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { discardActionsFor } = require('./dependency-discard.js');
const { planDiscardSweep, runDiscardSweep } = require('./dependency-discard-sweep.js');

function makePipeline(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discard-sweep-'));
  for (const [rel, obj] of Object.entries(files)) {
    const file = path.join(dir, 'queue', rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2));
  }
  return dir;
}

const discard = (reason) => ({ stage: 'branch-verdict', detail: `discard: ${reason}` });

function waitFixture() {
  return makePipeline({
    'done/step-a.json': { id: 'step-a', status: 'done', history: [discard('superseded on main')] },
    'done/step-b.json': { id: 'step-b', status: 'done', history: [discard('abandoned branch')] },
    'done/step-c.json': { id: 'step-c', status: 'done', history: [discard('replaced')] },
    'done/adhoc-redo-c.json': { id: 'adhoc-redo-c', status: 'done', mergedAt: '2026-12-01T00:00:00Z', replaces: ['step-c'], history: [] },
    'adhoc/dep-1.json': { id: 'dep-1', status: 'pending', dependsOn: ['step-a'], history: [] },
    'adhoc/dep-2.json': { id: 'dep-2', status: 'pending', dependsOn: ['step-a', 'step-b'], history: [] },
    'pending/dep-3.json': { id: 'dep-3', status: 'pending', dependsOn: ['step-c'], history: [] },
    'pending/unrelated.json': { id: 'unrelated', status: 'pending', dependsOn: ['nothing-discarded'], history: [] },
  });
}

const readRecord = (dir, rel) => JSON.parse(fs.readFileSync(path.join(dir, 'queue', rel), 'utf8'));

test('planned actions equal discardActionsFor for each discarded step', () => {
  const dir = waitFixture();
  const expected = [
    ...discardActionsFor(dir, 'step-a', { reason: 'discard: superseded on main' }),
    ...discardActionsFor(dir, 'step-b', { reason: 'discard: abandoned branch' }),
    ...discardActionsFor(dir, 'step-c', { reason: 'discard: replaced' }),
  ];
  const plan = planDiscardSweep(dir);
  const key = (a) => JSON.stringify(a);
  assert.deepStrictEqual(plan.actions.map(key).sort(), expected.map(key).sort());
  assert.strictEqual(plan.steps, 3);
});

test('each dependent is applied once, including one waiting on two discarded steps', () => {
  const dir = waitFixture();
  const summary = runDiscardSweep(dir);
  assert.strictEqual(summary.dependents, 3);
  assert.strictEqual(summary.repointed, 1);
  assert.strictEqual(summary.clarified, 3);
  assert.deepStrictEqual(summary.failed, []);
  const dep2 = readRecord(dir, 'adhoc/dep-2.json');
  assert.strictEqual(dep2.status, 'needs-clarification');
  assert.strictEqual(dep2.history.filter((h) => h.stage === 'branch-verdict').length, 2);
});

test('a dependent with no replacement becomes needs-clarification with the discard reason in history', () => {
  const dir = waitFixture();
  runDiscardSweep(dir);
  const dep1 = readRecord(dir, 'adhoc/dep-1.json');
  assert.strictEqual(dep1.status, 'needs-clarification');
  const line = dep1.history.find((h) => h.stage === 'branch-verdict');
  assert.ok(line, 'branch-verdict history line written');
  assert.match(line.detail, /superseded on main/);
});

test('a dependent with a merged replacement is repointed to it', () => {
  const dir = waitFixture();
  runDiscardSweep(dir);
  const dep3 = readRecord(dir, 'pending/dep-3.json');
  assert.deepStrictEqual(dep3.dependsOn, ['adhoc-redo-c']);
  assert.notStrictEqual(dep3.status, 'needs-clarification');
});

test('no discarded steps leaves every record byte-identical and makes no writes', () => {
  const dir = makePipeline({
    'done/finished.json': { id: 'finished', status: 'done', history: [{ stage: 'applied', detail: 'agent/x' }] },
    'adhoc/waiting.json': { id: 'waiting', status: 'pending', dependsOn: ['finished'], history: [] },
  });
  const before = fs.readFileSync(path.join(dir, 'queue', 'adhoc', 'waiting.json'), 'utf8');
  const summary = runDiscardSweep(dir);
  assert.strictEqual(summary.dependents, 0);
  assert.strictEqual(summary.repointed, 0);
  assert.strictEqual(summary.clarified, 0);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'queue', 'adhoc', 'waiting.json'), 'utf8'), before);
});
