'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// redo-supersede-sweep.js: the done folder is read directly when the finished-records index cannot open.
// Run: node --test src/redo-supersede-open-fallback.test.js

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
const { doneFacts } = require('./redo-supersede-sweep.js');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-fallback-'));
  const doneDir = path.join(root, 'pipe', 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 't1.json'), JSON.stringify({ id: 't1', terminalDisposition: 'merged', mergedAt: '2026-01-01T00:00:00Z', promptContext: { redoOf: 'old1' }, history: [] }));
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
  assert.strictEqual(facts[0].redoOf, 'old1');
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

test('readRecord returns the parsed record, or null for a corrupt or missing file', () => {
  const f = fixture();
  let captured = null;
  const handle = { readFactsByProject: () => [], close() {} };
  withOpen((opts) => { captured = opts; return handle; }, () => {
    doneFacts(f.doneDir, { indexDir: f.indexDir, runId: 'RUN-RR', log: () => {} });
  });
  assert.ok(captured && typeof captured.readRecord === 'function');
  assert.strictEqual(captured.readRecord(path.join(f.doneDir, 't1.json')).id, 't1');
  const corrupt = path.join(f.doneDir, 'bad.json');
  fs.writeFileSync(corrupt, '{not json');
  assert.strictEqual(captured.readRecord(corrupt), null);
  assert.strictEqual(captured.readRecord(path.join(f.doneDir, 'missing.json')), null);
});
