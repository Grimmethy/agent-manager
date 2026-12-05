'use strict';

// review-wanted-check.js: verifies a draft meets all numbered WANTED points from its task.
// Tests cover blocking on missing points, unwired modules, and the FF-18 replay.

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkWanted, checkPointInDiff, checkModuleWired } = require('./review-wanted-check.js');

test('checkWanted: blocks when points are missing', () => {
  const task = {
    promptContext: {
      rawText: `
WANTED:
1. Pick any free cloud lane
2. Switch the lane's model override to Sonnet
3. Pin the lane
`
    },
    rawDiff: '--- a/src/test.js\n+++ b/src/test.js\n@@ -1,3 +1,3 @@\n- const x = 1;\n+ const x = 2;\n+ const lane = lanes[0];'
  };
  
  const result = checkWanted({ task, diffText: task.rawDiff, repoRoot: '/tmp' });
  
  assert.equal(result.verdict, 'blocked');
  assert.ok(result.missingPoints.includes(2), 'should miss point 2');
  assert.ok(result.missingPoints.includes(3), 'should miss point 3');
  assert.ok(result.summary.includes('2'), 'summary should name point 2');
  assert.ok(result.summary.includes('3'), 'summary should name point 3');
});

test('checkWanted: approves when all points are built', () => {
  const task = {
    promptContext: {
      rawText: `
WANTED:
1. Pick any free cloud lane
2. Switch the lane model override to Sonnet
`
    },
    rawDiff: `--- a/src/test.js
+++ b/src/test.js
@@ -1,3 +1,6 @@
- const x = 1;
+ const freeLane = lanes.find(l => l.status === 'free');
+ const cloudModel = 'Sonnet';
+ const switchStatus = true;
+ const pickLane = freeLane;`
  };
  
  const result = checkWanted({ task, diffText: task.rawDiff, repoRoot: '/tmp' });
  
  assert.equal(result.verdict, 'approved');
  assert.equal(result.missingPoints.length, 0);
});

test('checkWanted: blocks on unwired new module', () => {
  const task = {
    promptContext: {
      rawText: `
WANTED:
1. Add a new helper module
`
    },
    rawDiff: `--- /dev/null
+++ b/src/new-helper.js
@@ -0,0 +1,5 @@
+ function helper() {
+   return 42;
+ }
+
+ module.exports = { helper };
--- a/src/other.js
+++ b/src/other.js
@@ -1,3 +1,3 @@
- const x = 1;
+ const x = 2;
`
  };
  
  const result = checkWanted({ task, diffText: task.rawDiff, repoRoot: '/tmp' });
  
  assert.equal(result.verdict, 'blocked');
  assert.ok(result.newUnwiredModules.length > 0, 'should find unwired module');
  assert.ok(result.summary.includes('not wired'), 'summary should mention unwired');
});

test('checkWanted: approves new module when wired', () => {
  const task = {
    promptContext: {
      rawText: `
WANTED:
1. Add a new helper module
`
    },
    rawDiff: `--- /dev/null
+++ b/src/new-helper.js
@@ -0,0 +1,5 @@
+ function helper() {
+   return 42;
+ }
+
+ module.exports = { helper };
--- a/src/other.js
+++ b/src/other.js
@@ -1,3 +1,4 @@
+ const { helper } = require('src/new-helper');
- const x = 1;
+ const x = 2;
`
  };
  
  const result = checkWanted({ task, diffText: task.rawDiff, repoRoot: '/tmp' });
  
  assert.equal(result.verdict, 'approved');
  assert.equal(result.newUnwiredModules.length, 0);
});

test('checkWanted: approves when no WANTED points', () => {
  const task = {
    promptContext: {
      rawText: 'Just a regular task with no WANTED section.'
    },
    rawDiff: '--- a/x.js\n+++ b/x.js\n-a\n+b'
  };
  
  const result = checkWanted({ task, diffText: task.rawDiff, repoRoot: '/tmp' });
  
  assert.equal(result.verdict, 'approved');
});

test('FF-18 replay: blocks with points 2-6 named', () => {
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
    rawDiff: `--- a/src/carry-pin.js
+++ b/src/carry-pin.js
@@ -1,3 +1,3 @@
- const lane = lanes[0];
+ const lane = lanes.find(l => l.status === 'free') || lanes[0];`
  };
  
  const result = checkWanted({ task, diffText: task.rawDiff, repoRoot: '/tmp' });
  
  assert.equal(result.verdict, 'blocked', 'FF-18 draft should be blocked');
  assert.ok(result.missingPoints.includes(2), 'should miss point 2');
  assert.ok(result.missingPoints.includes(3), 'should miss point 3');
  assert.ok(result.missingPoints.includes(4), 'should miss point 4');
  assert.ok(result.missingPoints.includes(5), 'should miss point 5');
  assert.ok(result.missingPoints.includes(6), 'should miss point 6');
  assert.ok(result.summary.includes('2'), 'summary should name point 2');
  assert.ok(result.summary.includes('3'), 'summary should name point 3');
  assert.ok(result.summary.includes('4'), 'summary should name point 4');
  assert.ok(result.summary.includes('5'), 'summary should name point 5');
  assert.ok(result.summary.includes('6'), 'summary should name point 6');
});

test('checkPointInDiff: returns not built when no keywords match', () => {
  const point = { text: 'Switch the lane to Sonnet' };
  const diff = 'const x = 1;';
  
  const result = checkPointInDiff(point, diff);
  
  assert.equal(result.status, 'not built');
});

test('checkModuleWired: returns wired when import found', () => {
  const result = checkModuleWired('src/helper.js', '/tmp', "require('./helper')");
  
  assert.equal(result.wired, true);
});

test('checkModuleWired: returns not wired when no import', () => {
  const result = checkModuleWired('src/helper.js', '/tmp', 'const x = 1;');
  
  assert.equal(result.wired, false);
});
