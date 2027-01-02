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
const EDGE_TESTS_TITLE = 'Add foo edge-case tests';
const BAR_TITLE = 'Add bar helper';
const CODE_RAW = 'Add src/foo.js exporting foo().';
const TESTS_RAW = 'Write tests in test/foo.test.js for src/foo.js.';
const EDGE_RAW = 'Write edge-case tests in test/foo.edge.test.js for src/foo.js.';
const BAR_RAW = 'Add src/bar.js exporting bar().';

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

// Every queued adhoc record written by queueSubTasks, parsed. Records that are not JSON are skipped.
function queuedRecords(pipelineDir) {
  const out = [];
  for (const full of walkFiles(path.join(pipelineDir, 'queue', 'adhoc'))) {
    try { out.push({ file: full, text: fs.readFileSync(full, 'utf8'), obj: JSON.parse(fs.readFileSync(full, 'utf8')) }); } catch (e) { /* not a record */ }
  }
  return out;
}

function recordFor(pipelineDir, title) {
  // A hub member's title carries its HUB#### prefix, so match on the submitted title as a substring.
  return queuedRecords(pipelineDir).find((r) => r.obj && typeof r.obj.title === 'string' && r.obj.title.includes(title));
}

function runQueue(subTasks) {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-folds-test-'));
  const parentTask = { id: 'parent-task-folds', title: 'Parent feature', rawText: 'Parent feature', promptContext: {} };
  const queued = queueSubTasks(subTasks, pipelineDir, parentTask.id, parentTask);
  return { pipelineDir, queued };
}

test('a tests-only fold logs the tests piece as dropped and not the kept code piece', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-folds-test-'));
  const subTasks = [
    { title: CODE_TITLE, rawText: CODE_RAW, files: ['src/foo.js'] },
    { title: TESTS_TITLE, rawText: TESTS_RAW, files: ['test/foo.test.js'] },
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

test('the tests-only piece text is folded into the kept code piece record, and no record is queued for the tests piece', () => {
  const { pipelineDir } = runQueue([
    { title: CODE_TITLE, rawText: CODE_RAW, files: ['src/foo.js'] },
    { title: TESTS_TITLE, rawText: TESTS_RAW, files: ['test/foo.test.js'] },
  ]);
  const code = recordFor(pipelineDir, CODE_TITLE);
  assert.ok(code, 'kept code piece must be queued as a record');
  assert.ok(code.text.includes(TESTS_RAW), 'kept code piece record must carry the folded tests text');
  assert.ok(code.text.includes('TESTS FOR THIS PIECE'), 'folded text must be marked as tests for this piece');
  assert.equal(recordFor(pipelineDir, TESTS_TITLE), undefined, 'tests-only piece must not be queued as its own record');
});

test('the kept code piece carries the files of the tests piece folded into it', () => {
  const { pipelineDir } = runQueue([
    { title: CODE_TITLE, rawText: CODE_RAW, files: ['src/foo.js'] },
    { title: TESTS_TITLE, rawText: TESTS_RAW, files: ['test/foo.test.js'] },
  ]);
  const code = recordFor(pipelineDir, CODE_TITLE);
  assert.ok(code, 'kept code piece must be queued as a record');
  assert.ok(code.text.includes('test/foo.test.js'), 'kept code piece must list the folded tests file');
  assert.ok(code.text.includes('src/foo.js'), 'kept code piece must keep its own file');
});

test('a code piece that is not a tests-only piece is never folded or logged as dropped', () => {
  const { pipelineDir, queued } = runQueue([
    { title: CODE_TITLE, rawText: CODE_RAW, files: ['src/foo.js'] },
    { title: TESTS_TITLE, rawText: TESTS_RAW, files: ['test/foo.test.js'] },
    { title: BAR_TITLE, rawText: BAR_RAW, files: ['src/bar.js'] },
  ]);
  const folds = queued.folds || [];
  assert.equal(folds.filter((f) => f.title === BAR_TITLE).length, 0, 'code piece for bar must not be folded');
  const code = recordFor(pipelineDir, CODE_TITLE);
  assert.ok(code, 'kept code piece must be queued as a record');
  assert.ok(code.text.includes(TESTS_RAW), 'tests text must still fold into the foo code piece');
  assert.ok(!code.text.includes(BAR_RAW), 'bar code text must not be folded into the foo code piece');
  assert.ok(recordFor(pipelineDir, BAR_TITLE), 'bar code piece must be queued as its own record');
  const dropped = historyDroppedLines(pipelineDir);
  assert.ok(!dropped.some((l) => l.includes(BAR_TITLE)), 'bar code piece must not be logged as dropped');
});

test('two tests-only pieces folded into one code piece keep their submitted order', () => {
  const { pipelineDir } = runQueue([
    { title: CODE_TITLE, rawText: CODE_RAW, files: ['src/foo.js'] },
    { title: TESTS_TITLE, rawText: TESTS_RAW, files: ['test/foo.test.js'] },
    { title: EDGE_TESTS_TITLE, rawText: EDGE_RAW, files: ['test/foo.edge.test.js'] },
  ]);
  const code = recordFor(pipelineDir, CODE_TITLE);
  assert.ok(code, 'kept code piece must be queued as a record');
  const first = code.text.indexOf(TESTS_RAW);
  const second = code.text.indexOf(EDGE_RAW);
  assert.ok(first >= 0, 'first tests piece text must be folded in');
  assert.ok(second >= 0, 'second tests piece text must be folded in');
  assert.ok(first < second, 'folded tests text must keep the submitted order');
  assert.equal(recordFor(pipelineDir, EDGE_TESTS_TITLE), undefined, 'second tests piece must not be queued as its own record');
});
