'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// branch-conflict-readmit-sweep.js: the done folder is read through finished-records.js. When the index cannot open, the folder is read directly and the log names the run id. Any other error propagates.
// Run: node --test src/branch-conflict-readmit-open-fallback.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const finishedRecords = require('./finished-records.js');
const realOpen = finishedRecords.openFinishedRecords;
// The caller reads openFinishedRecords off the module object at call time, so the stub is seen.
const withOpen = async (impl, fn) => {
  finishedRecords.openFinishedRecords = impl;
  try { return await fn(); } finally { finishedRecords.openFinishedRecords = realOpen; }
};
const { sweepBranchConflicts } = require('./branch-conflict-readmit-sweep.js');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-fallback-'));
  const pipelineDir = path.join(root, 'pipe');
  const doneDir = path.join(pipelineDir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 't1.json'), JSON.stringify({
    id: 't1', domain: 'adhoc', source: 'derived_task', status: 'done', terminalDisposition: 'pending-merge',
    promptContext: { rawText: 'fix it' }, history: [{ stage: 'applied', at: 'x', detail: 'agent/t1' }],
  }));
  return { pipelineDir, indexDir: path.join(root, 'idx') };
}

// Stubbed git: no branch resolves, so the sweep gets past the listing and nothing reaches a live system.
const noGit = () => ({ code: 2, out: '' });
const sweep = (f, extra = {}) => sweepBranchConflicts({
  pipelineDir: f.pipelineDir, repoRoot: f.pipelineDir, mainBranch: 'main', dryRun: true, modeOverride: 'on',
  fetch: false, git: noGit, requeue: async () => { throw new Error('must not requeue'); },
  env: { AGENT_MANAGER_QUEUE_EVENTS: 'off' }, indexDir: f.indexDir, runId: 'RUN-FALLBACK-42', ...extra,
});

// Records every git call and answers "no such branch" (code 2). The sweep reaches the branch lookup for each done record it examines and stops there,
// so the calls show which records were examined and nothing live is touched.
const recordingGit = (calls) => (repoRoot, args) => { calls.push(args.join(' ')); return { code: 2, out: '' }; };
const quietly = async (fn) => {
  const orig = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = orig; }
};

test('FINISHED_RECORDS_OPEN: the done folder is read directly and the log names the run id', async () => {
  const f = fixture();
  const err = new Error('index locked');
  err.code = 'FINISHED_RECORDS_OPEN';
  const logs = [];
  const orig = console.error;
  console.error = (...a) => logs.push(a.join(' '));
  let s;
  try {
    s = await withOpen(() => { throw err; }, () => sweep(f));
  } finally {
    console.error = orig;
  }
  assert.equal(s.errors, 0);
  assert.ok(logs.some((l) => l.includes('RUN-FALLBACK-42')), 'the log line names the run id');
});

test('FINISHED_RECORDS_OPEN: the fallback reads the done folder, so the pending-merge record t1 is examined', async () => {
  const f = fixture();
  const err = new Error('index locked');
  err.code = 'FINISHED_RECORDS_OPEN';
  const calls = [];
  const s = await quietly(() => withOpen(() => { throw err; }, () => sweep(f, { git: recordingGit(calls) })));
  assert.equal(s.errors, 0);
  assert.ok(calls.includes('rev-parse --verify origin/agent/t1'), 'the done record t1 reached the branch check (the done folder was read)');
});

test('an error with code FINISHED_RECORDS_OPEN takes the fallback whatever its message says', async () => {
  const f = fixture();
  const err = new Error('some unrelated wording');
  err.code = 'FINISHED_RECORDS_OPEN';
  const calls = [];
  const s = await quietly(() => withOpen(() => { throw err; }, () => sweep(f, { git: recordingGit(calls) })));
  assert.equal(s.errors, 0);
  assert.ok(calls.includes('rev-parse --verify origin/agent/t1'), 'the fallback read the done folder');
});

test('any other error from reading the index propagates out of the sweep unchanged', async () => {
  const f = fixture();
  const err = new Error('disk gone');
  err.code = 'SOMETHING_ELSE';
  const handle = { readFactsByProject() { throw err; }, close() {} };
  let thrown = null;
  try {
    await withOpen(() => handle, () => sweep(f));
  } catch (e) {
    thrown = e;
  }
  assert.strictEqual(thrown, err);
});

test('an error whose message says FINISHED_RECORDS_OPEN but whose code differs propagates unchanged', async () => {
  const f = fixture();
  const err = new Error('FINISHED_RECORDS_OPEN: the wording alone is not the code');
  err.code = 'SOMETHING_ELSE';
  let thrown = null;
  try {
    await withOpen(() => { throw err; }, () => sweep(f));
  } catch (e) {
    thrown = e;
  }
  assert.strictEqual(thrown, err);
});
