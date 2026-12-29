'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// fix-signature-sweep.js: the done folder is read directly when the finished-records index cannot open.
// Run: node --test src/fix-signature-open-fallback.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const finishedRecords = require('./finished-records.js');
const realOpen = finishedRecords.openFinishedRecords;
const { sweepKnownFixedFailures } = require('./fix-signature-sweep.js');

// The stub is installed before the sweep runs; the sweep reads openFinishedRecords off the module object at call time.
// The sweep's default log is console.error, so its lines are captured here.
async function withStub(impl, fn) {
  finishedRecords.openFinishedRecords = impl;
  const realError = console.error;
  const lines = [];
  console.error = (...a) => lines.push(a.join(' '));
  try {
    return { result: await fn(), lines };
  } finally {
    finishedRecords.openFinishedRecords = realOpen;
    console.error = realError;
  }
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-fallback-'));
  const pipelineDir = path.join(root, 'pipe');
  const doneDir = path.join(pipelineDir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 't1.json'), JSON.stringify({
    id: 't1', source: 'derived_task', supersededBy: { state: 'merged' },
    history: [{ stage: 'applied', detail: 'agent/x-1 abc' }],
  }));
  return { pipelineDir, indexDir: path.join(root, 'idx') };
}

// appliesScope 'parked' keeps the done-unmerged-branch candidate loop out of it, so the only done-folder read is the merged-replacement pass.
const entry = { id: 'fx-1', fixedIn: 'test', applies: () => false, appliesScope: 'parked' };

test('FINISHED_RECORDS_OPEN: one log line names the run id and the done folder is read directly', async () => {
  const f = fixture();
  const err = new Error('index locked');
  err.code = 'FINISHED_RECORDS_OPEN';
  const { result, lines } = await withStub(() => { throw err; }, () => sweepKnownFixedFailures({
    pipelineDir: f.pipelineDir, entries: [entry], dryRun: true, indexDir: f.indexDir, runId: 'RUN-FALLBACK-42',
  }));
  const mine = lines.filter((l) => l.includes('RUN-FALLBACK-42'));
  assert.strictEqual(mine.length, 1);
  assert.strictEqual(result.mergedDiscards.checked, 1, 'the record was read from the folder');
});

test('any other open error is rethrown unchanged', async () => {
  const f = fixture();
  const err = new Error('disk gone');
  err.code = 'SOMETHING_ELSE';
  const { result } = await withStub(() => { throw err; }, () => sweepKnownFixedFailures({
    pipelineDir: f.pipelineDir, entries: [entry], dryRun: true, indexDir: f.indexDir, runId: 'RUN-X',
  }).then(() => null, (e) => e));
  assert.strictEqual(result, err);
});

test('only .json names are read: a valid record under another file name is not counted', async () => {
  const f = fixture();
  const done = path.join(f.pipelineDir, 'queue', 'done');
  fs.writeFileSync(path.join(done, 't2.txt'), JSON.stringify({
    id: 't2', source: 'derived_task', supersededBy: { state: 'merged' },
    history: [{ stage: 'applied', detail: 'agent/x-2 def' }],
  }));
  const err = new Error('index locked');
  err.code = 'FINISHED_RECORDS_OPEN';
  const { result } = await withStub(() => { throw err; }, () => sweepKnownFixedFailures({
    pipelineDir: f.pipelineDir, entries: [entry], dryRun: true, indexDir: f.indexDir, runId: 'RUN-TXT',
  }));
  assert.strictEqual(result.mergedDiscards.checked, 1, 'only t1.json is read');
});

test('unreadable and non-object json records are skipped, and the sweep resolves', async () => {
  const f = fixture();
  const done = path.join(f.pipelineDir, 'queue', 'done');
  fs.writeFileSync(path.join(done, 'broken.json'), '{not json');
  fs.writeFileSync(path.join(done, 'seven.json'), '7');
  const err = new Error('index locked');
  err.code = 'FINISHED_RECORDS_OPEN';
  const { result } = await withStub(() => { throw err; }, () => sweepKnownFixedFailures({
    pipelineDir: f.pipelineDir, entries: [entry], dryRun: true, indexDir: f.indexDir, runId: 'RUN-BROKEN',
  }));
  assert.strictEqual(result.mergedDiscards.checked, 1, 'broken and non-object records are skipped');
});

test('the index handle is closed once after a read and once after a failed read', async () => {
  const f = fixture();
  let closes = 0;
  const good = { readFactsByProject: () => [], close: () => { closes += 1; } };
  await withStub(() => good, () => sweepKnownFixedFailures({
    pipelineDir: f.pipelineDir, entries: [entry], dryRun: true, indexDir: f.indexDir, runId: 'RUN-CLOSE-OK',
  }));
  assert.strictEqual(closes, 1, 'closed after a successful read');

  closes = 0;
  const boom = new Error('disk gone');
  const bad = { readFactsByProject: () => { throw boom; }, close: () => { closes += 1; } };
  const { result } = await withStub(() => bad, () => sweepKnownFixedFailures({
    pipelineDir: f.pipelineDir, entries: [entry], dryRun: true, indexDir: f.indexDir, runId: 'RUN-CLOSE-BAD',
  }).then(() => null, (e) => e));
  assert.strictEqual(result, boom, 'the non-open error reaches the caller unchanged');
  assert.strictEqual(closes, 1, 'closed after a failed read');
});

test('with no queue/done folder the merged-replacement pass checks nothing and resolves', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-fallback-nodone-'));
  const pipelineDir = path.join(root, 'pipe');
  fs.mkdirSync(pipelineDir, { recursive: true });
  const err = new Error('index locked');
  err.code = 'FINISHED_RECORDS_OPEN';
  const { result } = await withStub(() => { throw err; }, () => sweepKnownFixedFailures({
    pipelineDir, entries: [entry], dryRun: true, indexDir: path.join(root, 'idx'), runId: 'RUN-NODONE',
  }));
  assert.strictEqual(result.mergedDiscards.checked, 0);
});
