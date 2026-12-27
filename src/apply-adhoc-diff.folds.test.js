'use strict';
// Regression test: the history for a tests-only fold must log the tests-only piece as dropped,
// and must NOT log the kept code piece as dropped.
// Run: node --test src/apply-adhoc-diff.folds.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { queueSubTasks } = require('./apply-adhoc-diff.js');

const CODE_TITLE = 'Add foo helper';
const TESTS_TITLE = 'Write tests for foo helper';

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function historyDroppedLines(pipelineDir) {
  const out = [];
  for (const full of walkFiles(pipelineDir)) {
    for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
      if (line.includes('proposal-dropped')) out.push(line);
    }
  }
  return out;
}

test('a tests-only fold logs the tests piece as dropped and not the kept code piece', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-folds-test-'));
  const subTasks = [
    { title: CODE_TITLE, rawText: 'Add src/foo.js exporting foo().', files: ['src/foo.js'] },
    { title: TESTS_TITLE, rawText: 'Write tests in test/foo.test.js for src/foo.js.', files: ['test/foo.test.js'] },
  ];
  const parentTask = { id: 'parent-task-folds', title: 'Parent feature', rawText: 'Parent feature', promptContext: {} };
  const queued = queueSubTasks(subTasks, pipelineDir, parentTask.id, parentTask);
  const folds = queued.folds || [];

  const testsFold = folds.filter((f) => f.title === TESTS_TITLE);
  assert.equal(testsFold.length, 1, 'tests-only piece should be folded exactly once');
  assert.equal(testsFold[0].reason, `folded-into:${CODE_TITLE}`);
  assert.equal(folds.filter((f) => f.title === CODE_TITLE).length, 0, 'kept code piece must not appear as folded');

  const dropped = historyDroppedLines(pipelineDir);
  assert.equal(dropped.length, 1, `expected exactly one proposal-dropped line, got ${dropped.length}`);
  assert.ok(dropped[0].includes(TESTS_TITLE), 'dropped line should name the tests-only piece');
  assert.ok(dropped[0].includes(`folded-into:${CODE_TITLE}`), 'dropped line should carry the folded-into reason');
  assert.ok(!dropped.some((l) => l.includes(CODE_TITLE) && l.includes('folded-into:' + CODE_TITLE) && !l.includes(TESTS_TITLE)), 'kept code piece must not be logged as dropped');
});
