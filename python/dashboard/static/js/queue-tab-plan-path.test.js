'use strict';

// Unit test for the plan-path resolution lines on the Tasks-tab card. queue-tab.js is a
// plain browser <script> with no module.exports, so this extracts the one pure function
// (planPathResolutionLines) from its source and evaluates it under node. It does not load
// the DOM; the 375 px browser check is a separate person's check (see the task notes).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, 'queue-tab.js'), 'utf8');
const start = src.indexOf('function planPathResolutionLines(');
assert.ok(start >= 0, 'planPathResolutionLines must exist in queue-tab.js');
const end = src.indexOf('\n}\n', start) + 3;
const planPathResolutionLines = new Function(src.slice(start, end) + '\nreturn planPathResolutionLines;')();

test('two planPathResolutions entries produce two resolution lines', () => {
  const lines = planPathResolutionLines([
    { path: 'src/a.js', action: 'existing' },
    { path: 'src/new.js', action: 'created-by-default' },
  ]);
  assert.deepEqual(lines, ['src/a.js [existing]', 'src/new.js [created-by-default]']);
});

test('a task with no planPathResolutions produces no resolution lines', () => {
  assert.deepEqual(planPathResolutionLines(undefined), []);
  assert.deepEqual(planPathResolutionLines(null), []);
  assert.deepEqual(planPathResolutionLines([]), []);
});

test('an optional error entry renders as its own line', () => {
  const lines = planPathResolutionLines([
    { path: 'src/a.js', action: 'existing' },
    { kind: 'error', stage: 'git-ls-files', message: 'not a git repo' },
  ]);
  assert.equal(lines.length, 2);
  assert.equal(lines[1], 'plan path check failed: not a git repo');
});
