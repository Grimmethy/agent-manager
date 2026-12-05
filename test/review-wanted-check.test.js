'use strict';

// Tests for review-wanted-check.js: verify that a draft missing WANTED points is blocked,
// and that an unwired new module is blocked.

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkWanted } = require('../src/review-wanted-check.js');

test('draft missing one WANTED point is blocked with that point named', () => {
  const task = {
    id: 'test-task-1',
    promptContext: {
      rawText: `WANTED:
1. Do thing one
2. Do thing two
3. Do thing three`
    },
    rawDiff: `--- a/test.js
+++ b/test.js
@@ -1,3 +1,3 @@
- old
+ new code for thing one`
  };
  const result = checkWanted({ task, diffText: task.rawDiff, repoRoot: '/tmp' });
  assert.equal(result.verdict, 'blocked');
  assert.ok(result.missingPoints.includes(2), 'point 2 should be missing');
  assert.ok(result.missingPoints.includes(3), 'point 3 should be missing');
  assert.ok(result.summary.includes('2'), 'summary should mention point 2');
  assert.ok(result.summary.includes('3'), 'summary should mention point 3');
});

test('draft with all WANTED points addressed is approved', () => {
  const task = {
    id: 'test-task-2',
    promptContext: {
      rawText: `WANTED:
1. Do thing one
2. Do thing two`
    },
    rawDiff: `--- a/test.js
+++ b/test.js
@@ -1,3 +1,3 @@
- old
+ new code for thing one and thing two`
  };
  const result = checkWanted({ task, diffText: task.rawDiff, repoRoot: '/tmp' });
  assert.equal(result.verdict, 'approved');
  assert.equal(result.missingPoints.length, 0);
});

test('draft adding unwired new module is blocked', () => {
  const task = {
    id: 'test-task-3',
    promptContext: {
      rawText: `WANTED:
1. Add a new module`
    },
    rawDiff: `--- /dev/null
+++ b/src/new-module.js
@@ -0,0 +1,3 @@
+module.exports = {};
+--- a/test.js
+++ b/test.js
@@ -1,3 +1,3 @@
- old
+ new`
  };
  const result = checkWanted({ task, diffText: task.rawDiff, repoRoot: '/tmp' });
  assert.equal(result.verdict, 'blocked');
  assert.ok(result.newUnwiredModules.length > 0, 'should have unwired modules');
  assert.ok(result.summary.includes('not wired'), 'summary should mention unwired');
});

test('FF-18 fixture replay: blocks with points 2-6 named', () => {
  // FF-18 task: 6 WANTED points about switching model overrides
  // The draft that merged (70ffd65) only picked the first free lane from env settings
  // and did not implement the 6 WANTED points
  const task = {
    id: 'FF-18',
    promptContext: {
      rawText: `FF-18 of the overseer entry asked: pick ANY free cloud lane, switch its model override to Sonnet (then Opus), pin, switch it back when the task leaves drafting (6 numbered WANTED points).

WANTED:
1. Pick any free cloud lane from the configured lanes
2. Switch the lane's model override to Sonnet
3. Pin the lane
4. Switch the lane back to Opus when the task leaves drafting
5. Verify the switch happened
6. Log the operation

ACCEPTANCE:
- Lane model override changed to Sonnet
- Lane pinned
- Lane model override switched back to Opus`
    },
    // The actual draft that merged: only changed carryPin to pick first free lane
    rawDiff: `--- a/src/carry-pin.js
+++ b/src/carry-pin.js
@@ -1,3 +1,3 @@
- const lane = lanes[0];
+ const lane = lanes.find(l => l.status === 'free') || lanes[0];`
  };
  const result = checkWanted({ task, diffText: task.rawDiff, repoRoot: '/tmp' });
  assert.equal(result.verdict, 'blocked');
  assert.ok(result.missingPoints.includes(2), 'point 2 should be missing');
  assert.ok(result.missingPoints.includes(3), 'point 3 should be missing');
  assert.ok(result.missingPoints.includes(4), 'point 4 should be missing');
  assert.ok(result.missingPoints.includes(5), 'point 5 should be missing');
  assert.ok(result.missingPoints.includes(6), 'point 6 should be missing');
  assert.ok(result.summary.includes('2'), 'summary should mention point 2');
  assert.ok(result.summary.includes('3'), 'summary should mention point 3');
  assert.ok(result.summary.includes('4'), 'summary should mention point 4');
  assert.ok(result.summary.includes('5'), 'summary should mention point 5');
  assert.ok(result.summary.includes('6'), 'summary should mention point 6');
});

test('task with no WANTED points passes', () => {
  const task = {
    id: 'test-task-4',
    promptContext: {
      rawText: `Just a regular task with no WANTED section`
    },
    rawDiff: `--- a/test.js
+++ b/test.js
@@ -1,3 +1,3 @@
- old
+ new`
  };
  const result = checkWanted({ task, diffText: task.rawDiff, repoRoot: '/tmp' });
  assert.equal(result.verdict, 'approved');
});
