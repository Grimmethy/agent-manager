'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// brain-dump-reconcile-sweep.js: the done folders are read directly when the finished-records index cannot open.
// Run: node --test src/brain-dump-reconcile-open-fallback.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const finishedRecords = require('./finished-records.js');
const realOpen = finishedRecords.openFinishedRecords;
// Stub is installed before the caller runs; the caller reads openFinishedRecords off the module object at call time.
const withOpen = (impl, fn) => {
  finishedRecords.openFinishedRecords = impl;
  try { return fn(); } finally { finishedRecords.openFinishedRecords = realOpen; }
};
const { buildTaskIndex, lookupEntryInIndex } = require('./brain-dump-reconcile-sweep.js');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-fallback-'));
  const pipelineDir = path.join(root, 'pipe');
  const doneDir = path.join(pipelineDir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 't1.json'), JSON.stringify({ id: 't1', source: 'derived_task', promptContext: { brainDumpEntryId: 'bd-1' } }));
  return { pipelineDir, indexDir: path.join(root, 'idx') };
}

test('FINISHED_RECORDS_OPEN: the done folder is read directly and the log names the run id', () => {
  const f = fixture();
  const logs = [];
  const err = new Error('index locked');
  err.code = 'FINISHED_RECORDS_OPEN';
  const index = withOpen(() => { throw err; }, () => buildTaskIndex(f.pipelineDir, { indexDir: f.indexDir, log: (l) => logs.push(l), runId: 'RUN-FALLBACK-42' }));
  assert.deepEqual(lookupEntryInIndex({ id: 'bd-1' }, index), { taskId: 't1', how: 'brainDumpEntryId' });
  assert.ok(logs.some((l) => l.includes('RUN-FALLBACK-42')), 'the log line names the run id');
});

test('any other open error is rethrown unchanged', () => {
  const f = fixture();
  const err = new Error('disk gone');
  err.code = 'SOMETHING_ELSE';
  let thrown = null;
  withOpen(() => { throw err; }, () => {
    try { buildTaskIndex(f.pipelineDir, { indexDir: f.indexDir, log: () => {}, runId: 'RUN-X' }); } catch (e) { thrown = e; }
  });
  assert.strictEqual(thrown, err);
});
