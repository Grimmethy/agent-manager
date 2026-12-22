'use strict';
// Run: node --test src/lib/stacked-rebuild-failure.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { StackedRebuildFailure } = require('./stacked-rebuild-failure.js');

test('instance is an Error and a StackedRebuildFailure', () => {
  const err = new StackedRebuildFailure({ taskId: 'HUB1342', step: 'rebase', conflictingPaths: ['a.md'], rescueBranch: 'b-rescued' });
  assert.ok(err instanceof Error);
  assert.ok(err instanceof StackedRebuildFailure);
  assert.equal(err.name, 'StackedRebuildFailure');
});

test('the four fields are set', () => {
  const err = new StackedRebuildFailure({ taskId: 'HUB1342', step: 'cherry-pick', conflictingPaths: ['x.js', 'y.js'], rescueBranch: 'branch-rescued-1' });
  assert.equal(err.taskId, 'HUB1342');
  assert.equal(err.step, 'cherry-pick');
  assert.deepEqual(err.conflictingPaths, ['x.js', 'y.js']);
  assert.equal(err.rescueBranch, 'branch-rescued-1');
});

test('message names the task id, the step and every conflicting path', () => {
  const err = new StackedRebuildFailure({ taskId: 'HUB1342', step: 'rebase', conflictingPaths: ['docs/one.md', 'src/two.js'], rescueBranch: 'r' });
  assert.ok(err.message.includes('HUB1342'), err.message);
  assert.ok(err.message.includes('rebase'), err.message);
  assert.ok(err.message.includes('docs/one.md'), err.message);
  assert.ok(err.message.includes('src/two.js'), err.message);
});

test('empty conflicting paths produce a readable message', () => {
  const err = new StackedRebuildFailure({ taskId: 'HUB1342', step: 'rebase', conflictingPaths: [], rescueBranch: 'r' });
  assert.ok(err.message.includes('no conflicting paths reported'), err.message);
  assert.ok(err.message.includes('HUB1342'), err.message);
});

test('conflictingPaths is copied, so later caller mutation does not change the error', () => {
  const paths = ['a.md'];
  const err = new StackedRebuildFailure({ taskId: 'T', step: 'rebase', conflictingPaths: paths, rescueBranch: 'r' });
  paths.push('b.md');
  assert.deepEqual(err.conflictingPaths, ['a.md']);
});
