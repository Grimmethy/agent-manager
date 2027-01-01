'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { onPieceFinished, NO_CRITERIA } = require('./manager-check.js');
const queueEvents = require('./queue-events.js');
const { pass, start } = require('./stalled-task-question.js');

function tempPipeline() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-check-'));
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'queue-events'), { recursive: true });
  // Prime the next-step-check consumer so its position file exists; pass() treats a missing position as a first run.
  queueEvents.append(dir, { type: 'branch_merged', branch: 'agent/PRIME', taskId: 'PRIME' });
  queueEvents.drain(dir, 'next-step-check', { fs }).commit();
  return dir;
}

function writeDone(dir, id, rec, archived = false) {
  const folder = path.join(dir, 'queue', 'done', ...(archived ? ['_archived_no_action'] : []));
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify(rec, null, 2));
  return file;
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function covered(extra = {}) {
  return { id: 'T1', title: 'piece', acceptanceCriteria: ['npm test -- src/a.test.js passes'], executedVerification: { tests: { passedFiles: ['src/a.test.js'] } }, ...extra };
}

function passDeps(dir, extra = {}) {
  return { events: queueEvents, fs, log: () => {}, projects: [], repoRoot: dir, baseBranch: 'main', readBaseSha: () => null, checkNextSteps: () => [], ...extra };
}

test('covered: every criterion names a passed test file gives done true and no missing', () => {
  const dir = tempPipeline();
  const file = writeDone(dir, 'T1', covered());
  const out = onPieceFinished({ pipelineDir: dir, taskId: 'T1', fs });
  assert.deepEqual(out, { done: true, missing: [] });
  assert.deepEqual(readJson(file).managerCheck, { done: true, missing: [] });
});

test('one missing: a criterion with no test file or an unpassed test file is listed', () => {
  const dir = tempPipeline();
  const file = writeDone(dir, 'T1', covered({ acceptanceCriteria: ['npm test -- src/a.test.js passes', 'src/b.test.js passes', 'the page looks right'] }));
  onPieceFinished({ pipelineDir: dir, taskId: 'T1', fs });
  assert.deepEqual(readJson(file).managerCheck, { done: false, missing: ['src/b.test.js passes', 'the page looks right'] });
});

test('no criteria: done false with the no-criteria reason', () => {
  const dir = tempPipeline();
  const file = writeDone(dir, 'T1', { id: 'T1', title: 'piece' });
  onPieceFinished({ pipelineDir: dir, taskId: 'T1', fs });
  assert.deepEqual(readJson(file).managerCheck, { done: false, missing: ['no acceptance criteria on the record'] });
  assert.equal(NO_CRITERIA, 'no acceptance criteria on the record');
});

test('promptContext.acceptanceCriteria wins over the record list when present', () => {
  const dir = tempPipeline();
  const file = writeDone(dir, 'T1', covered({ acceptanceCriteria: ['src/unrelated.test.js passes'], promptContext: { acceptanceCriteria: ['npm test -- src/a.test.js passes'] } }));
  onPieceFinished({ pipelineDir: dir, taskId: 'T1', fs });
  assert.deepEqual(readJson(file).managerCheck, { done: true, missing: [] });
});

test('writing managerCheck changes no other field of the record', () => {
  const dir = tempPipeline();
  const rec = covered({ history: [{ at: '2026-12-01T00:00:00.000Z', stage: 'merge' }], blocks: ['T2'], promptContext: { rawText: 'x' } });
  const file = writeDone(dir, 'T1', rec);
  onPieceFinished({ pipelineDir: dir, taskId: 'T1', fs });
  const { managerCheck, ...rest } = readJson(file);
  assert.ok(managerCheck);
  assert.deepEqual(rest, rec);
});

test('an archived record is read from queue/done/_archived_no_action', () => {
  const dir = tempPipeline();
  const file = writeDone(dir, 'T1', covered(), true);
  onPieceFinished({ pipelineDir: dir, taskId: 'T1', fs });
  assert.equal(readJson(file).managerCheck.done, true);
});

test('no executedVerification: every criterion is listed as missing, without throwing', () => {
  const dir = tempPipeline();
  const file = writeDone(dir, 'T1', { id: 'T1', title: 'piece', acceptanceCriteria: ['npm test -- src/a.test.js passes'] });
  const expected = { done: false, missing: ['npm test -- src/a.test.js passes'] };
  assert.deepEqual(onPieceFinished({ pipelineDir: dir, taskId: 'T1', fs }), expected);
  assert.deepEqual(readJson(file).managerCheck, expected);
});

test('executedVerification null: every criterion is listed as missing, without throwing', () => {
  const dir = tempPipeline();
  const file = writeDone(dir, 'T1', { id: 'T1', title: 'piece', acceptanceCriteria: ['npm test -- src/a.test.js passes'], executedVerification: null });
  const expected = { done: false, missing: ['npm test -- src/a.test.js passes'] };
  assert.deepEqual(onPieceFinished({ pipelineDir: dir, taskId: 'T1', fs }), expected);
  assert.deepEqual(readJson(file).managerCheck, expected);
});

test('executedVerification.tests without passedFiles: every criterion is listed as missing', () => {
  const dir = tempPipeline();
  const file = writeDone(dir, 'T1', { id: 'T1', title: 'piece', acceptanceCriteria: ['npm test -- src/a.test.js passes'], executedVerification: { tests: {} } });
  const expected = { done: false, missing: ['npm test -- src/a.test.js passes'] };
  assert.deepEqual(onPieceFinished({ pipelineDir: dir, taskId: 'T1', fs }), expected);
  assert.deepEqual(readJson(file).managerCheck, expected);
});

test('a missing record, one that is not JSON and one that is not an object all throw', () => {
  const dir = tempPipeline();
  assert.throws(() => onPieceFinished({ pipelineDir: dir, taskId: 'T1', fs }), /missing/);
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'T2.json'), '{not json');
  assert.throws(() => onPieceFinished({ pipelineDir: dir, taskId: 'T2', fs }), /not JSON/);
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'T3.json'), '[1,2]');
  assert.throws(() => onPieceFinished({ pipelineDir: dir, taskId: 'T3', fs }), /not a JSON object/);
});

test('onPieceFinished sets no timer or interval', () => {
  const dir = tempPipeline();
  writeDone(dir, 'T1', covered());
  const real = { setTimeout: global.setTimeout, setInterval: global.setInterval };
  let set = 0;
  global.setTimeout = (...args) => { set += 1; return real.setTimeout(...args); };
  global.setInterval = (...args) => { set += 1; return real.setInterval(...args); };
  try {
    onPieceFinished({ pipelineDir: dir, taskId: 'T1', fs });
  } finally {
    global.setTimeout = real.setTimeout;
    global.setInterval = real.setInterval;
  }
  assert.equal(set, 0);
});

test('pass() on a branch_merged event writes managerCheck for the merged task', () => {
  const dir = tempPipeline();
  const file = writeDone(dir, 'T1', covered());
  queueEvents.drain(dir, 'next-step-check', { fs }).commit();
  queueEvents.append(dir, { type: 'branch_merged', branch: 'agent/T1', taskId: 'T1' });
  pass(dir, passDeps(dir));
  assert.equal(readJson(file).managerCheck.done, true);
});

test('pass(): a missing done record calls onCheckFailed once, appends no task_stalled, and commits', () => {
  const dir = tempPipeline();
  queueEvents.drain(dir, 'next-step-check', { fs }).commit();
  queueEvents.append(dir, { type: 'branch_merged', branch: 'agent/T9', taskId: 'T9' });
  const calls = [];
  pass(dir, passDeps(dir, { onCheckFailed: (c) => calls.push(c) }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].taskId, 'T9');
  assert.match(calls[0].error.message, /missing/);
  const stalled = queueEvents.drain(dir, 'probe-stalled', { fs }).events.filter((e) => e.type === 'task_stalled');
  assert.equal(stalled.length, 0);
  assert.equal(queueEvents.drain(dir, 'next-step-check', { fs }).events.length, 0);
});

test('pass(): without onCheckFailed the same case only logs and is committed', () => {
  const dir = tempPipeline();
  queueEvents.drain(dir, 'next-step-check', { fs }).commit();
  queueEvents.append(dir, { type: 'branch_merged', branch: 'agent/T9', taskId: 'T9' });
  const logs = [];
  pass(dir, passDeps(dir, { log: (m) => logs.push(m) }));
  assert.ok(logs.some((m) => /manager check of T9/.test(m)));
  assert.equal(queueEvents.drain(dir, 'next-step-check', { fs }).events.length, 0);
});

test('pass(): an onCheckFailed that throws leaves the position uncommitted', () => {
  const dir = tempPipeline();
  queueEvents.drain(dir, 'next-step-check', { fs }).commit();
  queueEvents.append(dir, { type: 'branch_merged', branch: 'agent/T9', taskId: 'T9' });
  pass(dir, passDeps(dir, { onCheckFailed: () => { throw new Error('store down'); } }));
  const left = queueEvents.drain(dir, 'next-step-check', { fs }).events.filter((e) => e.type === 'branch_merged');
  assert.equal(left.length, 1);
});

test('start: a missing done record files one question; the same failure while it is open files none', () => {
  const dir = tempPipeline();
  const home = tempPipeline();
  queueEvents.drain(dir, 'next-step-check', { fs }).commit();
  queueEvents.append(dir, { type: 'branch_merged', branch: 'agent/T9', taskId: 'T9' });
  const store = [];
  const questions = {
    listOpen: () => store.slice(),
    fileQuestion: (q) => { store.push({ id: `Q${store.length + 1}`, ...q }); return store[store.length - 1]; },
  };
  const opts = { projects: [{ pipelineDir: dir }], homeDir: home, fs, watch: () => ({ close() {}, on() {} }), events: queueEvents, questions, log: () => {} };
  const first = start(opts);
  first.stop();
  assert.equal(store.length, 1);
  assert.equal(store[0].title, 'Manager check failed: T9');
  assert.match(store[0].body, /Manager check key: T9 \| done record for T9 is missing/);
  queueEvents.append(dir, { type: 'branch_merged', branch: 'agent/T9', taskId: 'T9' });
  const second = start(opts);
  second.stop();
  assert.equal(store.length, 1);
});
