'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { applyHandoff } = require('./developer-case-apply.js');
const { AUDIT_FILENAME } = require('./developer-case-log.js');

const EIGHT_FIELDS = ['at', 'type', 'taskId', 'featureId', 'level', 'causeClass', 'action', 'outcome'];

function makeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dca-test-'));
  for (const s of ['adhoc', 'pending', 'blocked', 'done/_archived_no_action']) {
    fs.mkdirSync(path.join(dir, 'queue', s), { recursive: true });
  }
  return dir;
}

function put(dir, state, id, extra = {}) {
  const rec = { id, status: 'pending', title: id, promptContext: { rawText: 'x' }, history: [], ...extra };
  fs.writeFileSync(path.join(dir, 'queue', state, `${id}.json`), JSON.stringify(rec));
}

function exists(dir, rel) {
  return fs.existsSync(path.join(dir, 'queue', rel));
}

function auditLines(dir) {
  const p = path.join(dir, 'instances', AUDIT_FILENAME);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function lineFor(dir, action, outcome) {
  const line = auditLines(dir).find((e) => e.action === action && e.outcome === outcome);
  assert.ok(line, `expected a ${action} / ${outcome} line in the audit log`);
  return line;
}

function assertEightFields(line) {
  assert.deepEqual(Object.keys(line).sort(), [...EIGHT_FIELDS].sort());
  for (const k of EIGHT_FIELDS) assert.ok(line[k] !== undefined && line[k] !== null, `field ${k} is set`);
  assert.equal(line.type, 'developer-case');
}

const caseBase = { taskId: 'T-17', featureId: 'F-3', level: 'feature-developer', causeClass: 'context-cut-off' };

test('archive with a dependsOn id in no queue folder defers: no move, waits-on-open-dependsOn logged', async () => {
  const dir = makeDir();
  put(dir, 'adhoc', 'T-17', { dependsOn: ['T-404'] });
  const res = await applyHandoff({ kind: 'archive', reason: 'duplicate of missing work' }, caseBase, { pipelineDir: dir });
  assert.equal(res.deferred, true);
  assert.ok(exists(dir, 'adhoc/T-17.json'), 'task stays in adhoc');
  assert.ok(!exists(dir, 'done/_archived_no_action/T-17.json'));
  const line = lineFor(dir, 'dedup-link', 'waits-on-open-dependsOn');
  assertEightFields(line);
  assert.equal(line.taskId, 'T-17');
});

test('archive with a dependsOn id already archived (settled) archives via withdrawTask', async () => {
  const dir = makeDir();
  put(dir, 'adhoc', 'T-17', { dependsOn: ['T-09'] });
  put(dir, 'done/_archived_no_action', 'T-09');
  const res = await applyHandoff({ kind: 'archive', reason: 'duplicate of archived work' }, caseBase, { pipelineDir: dir });
  assert.equal(res.ok, true);
  assert.ok(!exists(dir, 'adhoc/T-17.json'));
  assert.ok(exists(dir, 'done/_archived_no_action/T-17.json'));
  const line = lineFor(dir, 'archive', 'archived');
  assertEightFields(line);
});

test('archive with an open dependsOn defers: no move, dedup-link waits-on-open-dependsOn line logged', async () => {
  const dir = makeDir();
  put(dir, 'adhoc', 'T-17', { dependsOn: ['T-09'] });
  put(dir, 'pending', 'T-09');
  const res = await applyHandoff({ kind: 'archive', reason: 'gave up' }, caseBase, { pipelineDir: dir });
  assert.equal(res.deferred, true);
  assert.ok(exists(dir, 'adhoc/T-17.json'));
  assert.ok(!exists(dir, 'done/_archived_no_action/T-17.json'));
  const line = lineFor(dir, 'dedup-link', 'waits-on-open-dependsOn');
  assertEightFields(line);
  assert.equal(line.taskId, 'T-17');
  assert.equal(line.featureId, 'F-3');
  assert.equal(line.level, 'feature-developer');
  assert.equal(line.causeClass, 'context-cut-off');
});

test('archive with a built-but-unmerged dependency (pending-merge, no mergedAt) defers the archive', async () => {
  const dir = makeDir();
  put(dir, 'adhoc', 'T-17', { dependsOn: ['T-09'] });
  put(dir, 'done', 'T-09', { terminalDisposition: 'pending-merge' });
  const res = await applyHandoff({ kind: 'archive', reason: 'duplicate of T-09' }, caseBase, { pipelineDir: dir });
  assert.equal(res.deferred, true);
  assert.ok(exists(dir, 'adhoc/T-17.json'), 'task stays in adhoc');
  assert.ok(!exists(dir, 'done/_archived_no_action/T-17.json'));
  const kept = JSON.parse(fs.readFileSync(path.join(dir, 'queue/adhoc/T-17.json'), 'utf8'));
  assert.deepEqual(kept.dependsOn, ['T-09'], 'task keeps its dependsOn');
  const line = lineFor(dir, 'dedup-link', 'waits-on-open-dependsOn');
  assertEightFields(line);
});

test('archive with an empty reason is refused and withdrawTask is not reached', async () => {
  const dir = makeDir();
  put(dir, 'adhoc', 'T-17');
  const res = await applyHandoff({ kind: 'archive', reason: '   ' }, caseBase, { pipelineDir: dir });
  assert.equal(res.ok, false);
  assert.ok(exists(dir, 'adhoc/T-17.json'));
  const line = lineFor(dir, 'archive', 'refused-no-reason');
  assertEightFields(line);
});

test('archive with a settled dependency (mergedAt set) and a reason archives via withdrawTask (move, not delete)', async () => {
  const dir = makeDir();
  put(dir, 'adhoc', 'T-17', { dependsOn: ['T-09'] });
  put(dir, 'done', 'T-09', { mergedAt: '2026-12-01T00:00:00Z' });
  const res = await applyHandoff({ kind: 'archive', reason: 'duplicate of finished work' }, caseBase, { pipelineDir: dir });
  assert.equal(res.ok, true);
  assert.ok(!exists(dir, 'adhoc/T-17.json'));
  const moved = JSON.parse(fs.readFileSync(path.join(dir, 'queue/done/_archived_no_action/T-17.json'), 'utf8'));
  assert.equal(moved.manualArchive.reason, 'duplicate of finished work');
  const line = lineFor(dir, 'archive', 'archived');
  assertEightFields(line);
});

test('archive with a noop dependency (terminalDisposition noop) counts as settled and archives', async () => {
  const dir = makeDir();
  put(dir, 'adhoc', 'T-17', { dependsOn: ['T-09'] });
  put(dir, 'done', 'T-09', { terminalDisposition: 'noop' });
  const res = await applyHandoff({ kind: 'archive', reason: 'nothing to build' }, caseBase, { pipelineDir: dir });
  assert.equal(res.ok, true);
  assert.ok(exists(dir, 'done/_archived_no_action/T-17.json'));
});

test('design-gap stops: no queue move, one pass-up design-gap line at level design-gap', async () => {
  const dir = makeDir();
  put(dir, 'blocked', 'T-17');
  const res = await applyHandoff({ kind: 'design-gap' }, caseBase, { pipelineDir: dir });
  assert.equal(res.stopped, true);
  assert.ok(exists(dir, 'blocked/T-17.json'));
  const line = lineFor(dir, 'pass-up', 'design-gap');
  assertEightFields(line);
  assert.equal(line.level, 'design-gap');
});

test('send-back without a change: no move, one pass-up no-change-given line', async () => {
  const dir = makeDir();
  put(dir, 'blocked', 'T-17');
  const res = await applyHandoff({ kind: 'send-back' }, caseBase, { pipelineDir: dir });
  assert.equal(res.ok, false);
  assert.ok(exists(dir, 'blocked/T-17.json'));
  const line = lineFor(dir, 'pass-up', 'no-change-given');
  assertEightFields(line);
});

test('send-back with a change moves the task from blocked to pending and the change is in the record', async () => {
  const dir = makeDir();
  put(dir, 'blocked', 'T-17');
  const change = 'Use the existing requeue helper instead of a new one.';
  const res = await applyHandoff({ kind: 'send-back', change }, caseBase, { pipelineDir: dir });
  assert.equal(res.ok, true);
  assert.ok(!exists(dir, 'blocked/T-17.json'));
  const moved = JSON.parse(fs.readFileSync(path.join(dir, 'queue/pending/T-17.json'), 'utf8'));
  assert.ok(moved.priorRejectionFeedback.includes(change), 'the change is in priorRejectionFeedback');
  const entry = moved.history.find((h) => h.stage === 'requeued');
  assert.equal(entry.requeueFeedback, change);
});

test('link-dependsOn requeues the task and logs one dedup-link linked line', async () => {
  const dir = makeDir();
  put(dir, 'blocked', 'T-17', { dependsOn: ['T-09'] });
  const res = await applyHandoff({ kind: 'link-dependsOn', feedback: 'waits on T-09' }, caseBase, { pipelineDir: dir });
  assert.equal(res.ok, true);
  assert.ok(exists(dir, 'pending/T-17.json'));
  const line = lineFor(dir, 'dedup-link', 'linked');
  assertEightFields(line);
});

test('link-dependsOn whose requeue fails logs one dedup-link requeue-failed line', async () => {
  const dir = makeDir();
  put(dir, 'adhoc', 'T-17', { dependsOn: ['T-09'] });
  const res = await applyHandoff({ kind: 'link-dependsOn', feedback: 'waits on T-09' }, caseBase, { pipelineDir: dir });
  assert.equal(res.ok, false);
  assert.ok(exists(dir, 'adhoc/T-17.json'));
  const line = lineFor(dir, 'dedup-link', 'requeue-failed');
  assertEightFields(line);
});
