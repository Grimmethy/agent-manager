'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// merged-work-sweep.js: the done folder is read directly when the finished-records index cannot open.
// Run: node --test src/merged-work-open-fallback.test.js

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
const { doneFacts } = require('./merged-work-sweep.js');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-fallback-'));
  const doneDir = path.join(root, 'pipe', 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 't1.json'), JSON.stringify({ id: 't1', terminalDisposition: 'merged', history: [] }));
  return { doneDir, indexDir: path.join(root, 'idx') };
}

test('FINISHED_RECORDS_OPEN: the done folder is read directly and the log names the run id', () => {
  const f = fixture();
  const logs = [];
  const err = new Error('index locked');
  err.code = 'FINISHED_RECORDS_OPEN';
  const facts = withOpen(() => { throw err; }, () => doneFacts(f.doneDir, { indexDir: f.indexDir, runId: 'RUN-FALLBACK-42', log: (l) => logs.push(l) }));
  assert.strictEqual(facts.length, 1);
  assert.strictEqual(facts[0].id, 't1');
  assert.strictEqual(facts[0].terminalDisposition, 'merged');
  assert.strictEqual(logs.filter((l) => l.includes('RUN-FALLBACK-42')).length, 1);
});

test('any other open error is rethrown unchanged', () => {
  const f = fixture();
  const err = new Error('disk gone');
  err.code = 'SOMETHING_ELSE';
  let thrown = null;
  withOpen(() => { throw err; }, () => {
    try { doneFacts(f.doneDir, { indexDir: f.indexDir, runId: 'RUN-X', log: () => {} }); } catch (e) { thrown = e; }
  });
  assert.strictEqual(thrown, err);
});

test('FINISHED_RECORDS_OPEN: the fallback returns every JSON record in the done folder, not just one', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.doneDir, 't2.json'), JSON.stringify({ id: 't2', terminalDisposition: 'merged', history: [] }));
  const err = new Error('index locked');
  err.code = 'FINISHED_RECORDS_OPEN';
  const facts = withOpen(() => { throw err; }, () => doneFacts(f.doneDir, { indexDir: f.indexDir, runId: 'RUN-ALL', log: () => {} }));
  assert.deepStrictEqual(facts.map((x) => x.id).sort(), ['t1', 't2']);
});

test('success path: the index facts are returned and no log line names the run id', () => {
  const f = fixture();
  const logs = [];
  const fact = { file: 't1.json', id: 't1', terminalDisposition: 'merged' };
  const handle = { readFactsByProject: () => [fact], close() {} };
  const facts = withOpen(() => handle, () => doneFacts(f.doneDir, { indexDir: f.indexDir, runId: 'RUN-OK-7', log: (l) => logs.push(l) }));
  assert.deepStrictEqual(facts, [fact]);
  assert.strictEqual(logs.filter((l) => l.includes('RUN-OK-7')).length, 0);
});

test('success path: the index handle is closed exactly once', () => {
  const f = fixture();
  let closed = 0;
  const handle = { readFactsByProject: () => [], close() { closed += 1; } };
  withOpen(() => handle, () => doneFacts(f.doneDir, { indexDir: f.indexDir, runId: 'RUN-CLOSE', log: () => {} }));
  assert.strictEqual(closed, 1);
});
