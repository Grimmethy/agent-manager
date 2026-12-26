'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pickAssignment } = require('./manager-assign.js');
const { pickNextPendingTask } = require('./next-claimable-task.js');

function mkPipeline() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-assign-'));
  fs.mkdirSync(path.join(root, 'queue', 'pending'), { recursive: true });
  fs.mkdirSync(path.join(root, 'queue', 'done'), { recursive: true });
  return root;
}

function listing(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      out.push(r);
      if (e.isDirectory()) walk(path.join(d, e.name), r);
    }
  };
  walk(dir, '');
  return out.sort();
}

function doneRecord(root, id) {
  fs.writeFileSync(path.join(root, 'queue', 'done', `${id}.json`), JSON.stringify({ id, mergedAt: new Date().toISOString() }));
}

test('chooses the highest-ranked pending task for a free lane', () => {
  const root = mkPipeline();
  const pick = pickAssignment({
    pipelineDir: root,
    freeLane: 'worker-a',
    rankedPending: [{ taskId: 'A', dependsOn: [] }, { taskId: 'B', dependsOn: [] }],
  });
  assert.deepStrictEqual(pick, { taskId: 'A', lane: 'worker-a' });
});

test('skips a task whose dependsOn is not merged and returns the next eligible task', () => {
  const root = mkPipeline();
  doneRecord(root, 'MERGED-DEP');
  const pick = pickAssignment({
    pipelineDir: root,
    freeLane: 'worker-a',
    rankedPending: [{ taskId: 'A', dependsOn: ['UNMERGED-DEP'] }, { taskId: 'B', dependsOn: ['MERGED-DEP'] }],
  });
  assert.strictEqual(pick.taskId, 'B');
  assert.notStrictEqual(pick.taskId, 'A');
});

test('no free lane returns null and changes nothing on disk', () => {
  const root = mkPipeline();
  fs.writeFileSync(path.join(root, 'queue', 'pending', 'A.json'), '{}');
  const before = listing(root);
  const pick = pickAssignment({ pipelineDir: root, freeLane: null, rankedPending: [{ taskId: 'A', dependsOn: [] }] });
  assert.strictEqual(pick, null);
  assert.deepStrictEqual(listing(root), before);
});

test('no pending task returns null and changes nothing on disk', () => {
  const root = mkPipeline();
  const before = listing(root);
  const pick = pickAssignment({ pipelineDir: root, freeLane: 'worker-a', rankedPending: [] });
  assert.strictEqual(pick, null);
  assert.deepStrictEqual(listing(root), before);
});

test('the claim path gives a freed lane the same task pickAssignment picks', () => {
  const root = mkPipeline();
  const pendingDir = path.join(root, 'queue', 'pending');
  fs.writeFileSync(path.join(pendingDir, 'A.json'), JSON.stringify({ id: 'A', title: 'A', dependsOn: ['UNMERGED-DEP'] }));
  fs.writeFileSync(path.join(pendingDir, 'B.json'), JSON.stringify({ id: 'B', title: 'B', dependsOn: [] }));
  const expected = pickAssignment({
    pipelineDir: root,
    freeLane: 'worker-a',
    rankedPending: [{ taskId: 'A', dependsOn: ['UNMERGED-DEP'] }, { taskId: 'B', dependsOn: [] }],
  });
  assert.strictEqual(pickNextPendingTask(pendingDir, 'worker-a'), `${expected.taskId}.json`);
});

test('skips a task with one merged and one unmerged dependency (every, not some)', () => {
  const root = mkPipeline();
  doneRecord(root, 'MERGED-DEP');
  const pick = pickAssignment({
    pipelineDir: root,
    freeLane: 'worker-a',
    rankedPending: [{ taskId: 'A', dependsOn: ['MERGED-DEP', 'UNMERGED-DEP'] }, { taskId: 'B', dependsOn: ['MERGED-DEP'] }],
  });
  assert.deepStrictEqual(pick, { taskId: 'B', lane: 'worker-a' });
});

test('skips a ranked item with no taskId and returns the next valid task', () => {
  const root = mkPipeline();
  const pick = pickAssignment({
    pipelineDir: root,
    freeLane: 'worker-a',
    rankedPending: [{ dependsOn: [] }, null, { taskId: 'B', dependsOn: [] }],
  });
  assert.deepStrictEqual(pick, { taskId: 'B', lane: 'worker-a' });
});

test('a non-array dependsOn is treated as no dependencies and the task is eligible', () => {
  const root = mkPipeline();
  const pick = pickAssignment({
    pipelineDir: root,
    freeLane: 'worker-a',
    rankedPending: [{ taskId: 'A', dependsOn: 'UNMERGED-DEP' }],
  });
  assert.deepStrictEqual(pick, { taskId: 'A', lane: 'worker-a' });
});

test('the returned lane is the freeLane passed in, not a fixed value', () => {
  const root = mkPipeline();
  const pick = pickAssignment({
    pipelineDir: root,
    freeLane: 'worker-b',
    rankedPending: [{ taskId: 'A', dependsOn: [] }],
  });
  assert.strictEqual(pick.lane, 'worker-b');
});

test('when every pending task has an unmerged dependency it returns null, not the first item', () => {
  const root = mkPipeline();
  const pick = pickAssignment({
    pipelineDir: root,
    freeLane: 'worker-a',
    rankedPending: [{ taskId: 'A', dependsOn: ['UNMERGED-1'] }, { taskId: 'B', dependsOn: ['UNMERGED-2'] }],
  });
  assert.strictEqual(pick, null);
});
