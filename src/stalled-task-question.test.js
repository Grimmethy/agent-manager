'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const queueEvents = require('./queue-events.js');
const questionStore = require('./question.js');
const { start } = require('./stalled-task-question.js');

const STATE_ENV = 'AGENT_MANAGER_CRITICAL_STATE_DIR';

// A temp pipeline with its own critical-state folder. The env var is restored and the folder removed afterwards.
function sandbox(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stalled-task-question-'));
  const prior = process.env[STATE_ENV];
  const stateDir = path.join(dir, 'critical');
  fs.mkdirSync(stateDir, { recursive: true });
  process.env[STATE_ENV] = stateDir;
  for (const f of ['adhoc', 'pending', 'blocked', 'needs-clarification', 'done']) fs.mkdirSync(path.join(dir, 'queue', f), { recursive: true });
  try { return body(dir, stateDir); } finally {
    if (prior === undefined) delete process.env[STATE_ENV]; else process.env[STATE_ENV] = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function putTask(dir, folder, rec) {
  fs.writeFileSync(path.join(dir, 'queue', folder, `${rec.id}.json`), JSON.stringify(rec));
}

function putCritical(stateDir, ids) {
  const items = ids.map((id) => ({ type: 'task', id, setAt: null, setBy: 'operator-ui', project: null }));
  fs.writeFileSync(path.join(stateDir, 'critical-state.json'), JSON.stringify({ ...items[0], items }));
}

function stall(dir, taskId, stage, reason) {
  queueEvents.append(dir, { type: 'task_stalled', taskId, project: dir, stage, reason, since: null });
}

// Starts the consumer over one pipeline with a fake watch. The pass at start runs inside start().
function startConsumer(dir, extra = {}) {
  const callbacks = [];
  const logs = [];
  const handle = start({
    projects: [{ pipelineDir: dir }],
    homeDir: dir,
    watch: (_dir, cb) => { callbacks.push(cb); return { close() {}, on() {} }; },
    log: (m) => logs.push(m),
    ...extra,
  });
  return { handle, callbacks, logs };
}

const openQuestions = (dir) => questionStore.listOpen({ pipelineDir: dir });
const positionFile = (dir) => path.join(dir, 'queue-events', 'positions', 'stalled-task-question.json');

test('1: a listed critical task that is blocked opens exactly one question for dev-manager', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T1', title: 'Ship the thing', status: 'blocked', blockedReason: 'waiting on the key', history: [{ at: '2026-12-22T10:00:00.000Z', stage: 'blocked', detail: 'worker stuck' }] });
  putTask(dir, 'pending', { id: 'C1', title: 'After', dependsOn: ['T1'] });
  putCritical(stateDir, ['T1']);
  stall(dir, 'T1', 'blocked', 'waiting on the key');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].holder, 'dev-manager');
  assert.equal(open[0].title, 'Stalled critical task: Ship the thing');
  assert.deepEqual(open[0].stalledTask, { id: 'T1', project: dir, stage: 'blocked', reason: 'waiting on the key', critical: true });
  for (const s of ['T1', 'blocked', 'waiting on the key', 'worker stuck', 'C1', 'Stall key: T1 | blocked | waiting on the key']) {
    assert.ok(open[0].body.includes(s), `body has ${s}`);
  }
}));

test('2: the same task, stage and reason again while the first question is open files nothing new', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T1', title: 'Ship the thing', blockedReason: 'waiting on the key' });
  putCritical(stateDir, ['T1']);
  stall(dir, 'T1', 'blocked', 'waiting on the key');
  const { handle, callbacks } = startConsumer(dir);
  stall(dir, 'T1', 'blocked', 'waiting on the key');
  callbacks[0]('change', 'journal.jsonl');
  handle.stop();
  assert.equal(openQuestions(dir).length, 1);
}));

test('3: a task that is not critical opens no question and the pass is committed', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T2', title: 'Ordinary', blockedReason: 'x' });
  putCritical(stateDir, ['T9']);
  stall(dir, 'T2', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
  assert.ok(fs.existsSync(positionFile(dir)), 'the pass was committed');
}));

test('4: a task that a listed critical task waits on through dependsOn opens one question', () => sandbox((dir, stateDir) => {
  putTask(dir, 'pending', { id: 'TA1', title: 'Listed', dependsOn: ['TB1'] });
  putTask(dir, 'blocked', { id: 'TB1', title: 'Blocked dependency', blockedReason: 'x' });
  putCritical(stateDir, ['TA1']);
  stall(dir, 'TB1', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.equal(open[0].title, 'Stalled critical task: Blocked dependency');
}));

test('5: an event whose task has left its folder opens no question and is logged as record-missing', () => sandbox((dir, stateDir) => {
  putCritical(stateDir, ['T1']);
  stall(dir, 'GONE', 'blocked', 'x');
  const { handle } = startConsumer(dir);
  handle.stop();
  assert.equal(openQuestions(dir).length, 0);
  const log = fs.readFileSync(path.join(dir, 'stalled-task-question.log.jsonl'), 'utf8');
  assert.ok(log.includes('"code":"record-missing"'));
}));

test('6: when fileQuestion throws once nothing is committed, and the next pass opens exactly one question', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T1', title: 'Ship the thing', blockedReason: 'r' });
  putCritical(stateDir, ['T1']);
  stall(dir, 'T1', 'blocked', 'r');
  let thrown = false;
  const flaky = {
    listOpen: (o) => questionStore.listOpen(o),
    fileQuestion: (...args) => {
      if (!thrown) { thrown = true; throw new Error('disk full'); }
      return questionStore.fileQuestion(...args);
    },
  };
  const { handle, callbacks, logs } = startConsumer(dir, { questions: flaky });
  assert.equal(openQuestions(dir).length, 0);
  assert.equal(fs.existsSync(positionFile(dir)), false, 'nothing was committed');
  assert.ok(logs.some((m) => m.includes('disk full')), 'the failure is logged');
  callbacks[0]('change', 'journal.jsonl');
  handle.stop();
  assert.equal(openQuestions(dir).length, 1);
  assert.ok(fs.existsSync(positionFile(dir)), 'the next pass was committed');
}));

test('7: the question it opens carries the five stalledTask values', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T1', title: 'Ship the thing', blockedReason: 'waiting on the key' });
  putCritical(stateDir, ['T1']);
  stall(dir, 'T1', 'blocked', 'waiting on the key');
  const { handle } = startConsumer(dir);
  handle.stop();
  const open = openQuestions(dir);
  assert.equal(open.length, 1);
  assert.deepEqual(open[0].stalledTask, { id: 'T1', project: dir, stage: 'blocked', reason: 'waiting on the key', critical: true });
}));
