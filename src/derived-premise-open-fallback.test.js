'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// derived-premise-sweep.js: the done folder is read through finished-records.js; when the index cannot open, the folder is read directly and the run id is logged once. Other errors are rethrown unchanged.
// Run: node --test src/derived-premise-open-fallback.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const finishedRecords = require('./finished-records.js');
const { sweepDerivedPremise } = require('./derived-premise-sweep.js');
const { registerTaskSource, registerSourceAlias, getRegisteredSource } = require('./task-source-registry.js');

if (!getRegisteredSource('triage_stand_in')) {
  registerTaskSource('triage_stand_in', { priority: 90, next: () => null, genuineVerdict: { idPrefix: 'deadcode-' } });
  registerSourceAlias('deadcode_triage', 'triage_stand_in');
}

const NOW = Date.parse('2026-09-21T12:00:00Z');
const RS = 'TaxHarvest/backend/src/services/runStore.js';
const GENUINE = '### AC-017 · Remove unused `_patchRun`\n\nStrength: Strong\nFiles: x\n\nProblem: p';
const realOpen = finishedRecords.openFinishedRecords;
const withOpen = (impl, fn) => {
  finishedRecords.openFinishedRecords = impl;
  try { return fn(); } finally { finishedRecords.openFinishedRecords = realOpen; }
};

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'derived-open-fallback-'));
  for (const s of ['adhoc', 'pending', 'review', 'approved', 'awaiting-confirm', 'blocked', 'needs-clarification', 'coordinating', 'derived', 'drafting/worker-1', 'done']) fs.mkdirSync(path.join(dir, 'queue', s), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'deadcode-_patchRun.json'), JSON.stringify({ id: 'deadcode-_patchRun', source: 'deadcode_triage', promptContext: { symbol: '_patchRun', definedIn: RS }, implementResponse: GENUINE }));
  fs.writeFileSync(path.join(dir, 'queue', 'dead-code-flags.json'), JSON.stringify([{ symbol: '_patchRun', definedIn: RS, callSites: [] }]));
  const iso = new Date(NOW - 3600 * 1000).toISOString();
  fs.writeFileSync(path.join(dir, 'queue', 'derived', 'patchrun-1.json'), JSON.stringify({ id: 'patchrun-1', source: 'derived_task', domain: 'adhoc', title: 'patchrun-1', createdAt: iso, history: [{ stage: 'created', at: iso }], promptContext: { rawText: 'In `runStore.js`, `_patchRun` (lines 38-43) unconditionally deletes p.status when the run is Stopped.', brainDumpEntryId: 'bd-patchrun-1' } }));
  return dir;
}

const sweep = (dir, extra = {}) => sweepDerivedPremise({ pipelineDir: dir, repoRoot: '/r', mainBranch: 'main', now: NOW, fetch: false, existsOnDisk: () => true, existsAtRef: () => false, indexDir: path.join(dir, 'idx'), ...extra });

test('FINISHED_RECORDS_OPEN: the done folder is read directly, the run id is logged once, and the verdict still applies', () => {
  delete process.env.AGENT_MANAGER_DERIVED_INERT_TARGET;
  const dir = fixture();
  const logs = [];
  const err = new Error('index locked');
  err.code = 'FINISHED_RECORDS_OPEN';
  const s = withOpen(() => { throw err; }, () => sweep(dir, { runId: 'RUN-FALLBACK-42', log: (l) => logs.push(l) }));
  assert.strictEqual(logs.filter((l) => l.includes('RUN-FALLBACK-42')).length, 1);
  assert.deepStrictEqual(s.archived, [{ id: 'patchrun-1', rule: 'target-unreferenced', from: 'derived' }]);
});

test('any other open error is rethrown unchanged', () => {
  delete process.env.AGENT_MANAGER_DERIVED_INERT_TARGET;
  const dir = fixture();
  const err = new Error('disk gone');
  err.code = 'SOMETHING_ELSE';
  let thrown = null;
  withOpen(() => { throw err; }, () => {
    try { sweep(dir, { log: () => {} }); } catch (e) { thrown = e; }
  });
  assert.strictEqual(thrown, err);
});
