'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Decompose citations carry a text anchor, never a bare line number (decompose-anchor.js).
// Run: node --test src/apply-adhoc-diff-anchor.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { queueSubTasks } = require('./apply-adhoc-diff.js');

function readQueuedAdhocTasks(pipelineDir) {
  const adhocDir = path.join(pipelineDir, 'queue', 'adhoc');
  return fs.readdirSync(adhocDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(adhocDir, f), 'utf8')));
}

test('queueSubTasks writes a string anchor for a piece whose text has a code span', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-anchor-'));
  queueSubTasks([
    { title: 'Add the guard', rawText: 'Add the guard that rejects empty input in `validateInput` inside src/guard.js.' },
  ], pipelineDir, 'parent-anchor-1', {});

  const [task] = readQueuedAdhocTasks(pipelineDir);
  assert.equal(typeof task.promptContext.anchor, 'string');
  assert.ok(task.promptContext.anchor.length > 0);
  assert.equal(task.promptContext.anchor, 'validateInput');
});

test('queueSubTasks writes no anchor and no line for a piece with no code span or quoted span', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-anchor-'));
  queueSubTasks([
    { title: 'Tidy the summary wording', rawText: 'Tidy the wording of the summary paragraph so it reads plainly.' },
  ], pipelineDir, 'parent-anchor-2', {});

  const [task] = readQueuedAdhocTasks(pipelineDir);
  assert.equal(Object.prototype.hasOwnProperty.call(task.promptContext, 'anchor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(task.promptContext, 'line'), false);
});
