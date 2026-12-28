'use strict';

// From the park event to the closed question, with the real listener, question store and handler. Only the model and the delivery are fakes.
const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const queueEvents = require('./queue-events.js');
const questions = require('./question.js');
const { start } = require('./stalled-task-question.js');
const { handleQuestion } = require('./question-handler.js');
const { triageMode, LOG_FILE } = require('./design-question-settle.js');

const SWITCH = 'AGENT_MANAGER_DESIGN_QUESTION_TRIAGE';
const before = { [SWITCH]: process.env[SWITCH], AGENT_MANAGER_CRITICAL_STATE_DIR: process.env.AGENT_MANAGER_CRITICAL_STATE_DIR };
const dirs = [];
afterEach(() => {
  for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

const ASK = 'BLOCKER-TYPE: design-question\nWhere does LIMIT live, src/a.js?';
function parkedPipeline(mode, openQuestions = ASK) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dq-settle-'));
  dirs.push(dir);
  for (const f of ['adhoc', 'pending', 'blocked', 'needs-clarification', 'done', 'questions']) fs.mkdirSync(path.join(dir, 'queue', f), { recursive: true });
  fs.mkdirSync(path.join(dir, 'critical'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), "'use strict';\nconst LIMIT = 7;\n");
  const git = (...args) => require('node:child_process').execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', 'src');
  git('commit', '-q', '-m', 'base');
  process.env.AGENT_MANAGER_CRITICAL_STATE_DIR = path.join(dir, 'critical');
  if (mode) process.env[SWITCH] = mode; else delete process.env[SWITCH];
  const file = path.join(dir, 'queue', 'needs-clarification', 'P1.json');
  fs.writeFileSync(file, JSON.stringify({
    id: 'P1', title: 'Raise the limit', generatedForRepoRoot: '/on/a/node', fromNode: 'n1', promptContext: { rawText: 'The limit is too low.' },
    needsClarification: { reason: 'design-decision', openQuestions }, history: [{ stage: 'needs-clarification', at: '2026-12-28T00:00:00.000Z' }],
  }));
  return { dir, file, text: fs.readFileSync(file, 'utf8') };
}
function listen(dir) {
  queueEvents.append(dir, { type: 'task_stalled', taskId: 'P1', project: dir, stage: 'needs-clarification', reason: 'design-decision', since: null });
  start({ projects: [{ pipelineDir: dir }], homeDir: dir, watch: () => ({ close() {} }), log: () => {} }).stop();
  return questions.listOpen({ pipelineDir: dir });
}
const recordOf = (dir) => {
  for (const f of ['pending', 'questions']) for (const n of fs.readdirSync(path.join(dir, 'queue', f))) if (n.startsWith('question-')) return JSON.parse(fs.readFileSync(path.join(dir, 'queue', f, n), 'utf8'));
  return null;
};
function claim(dir, replies, deliver = async () => ({ ok: true })) {
  const calls = { model: 0, delivered: [] };
  const project = { label: 'x', repoRoot: dir, pipelineDir: dir };
  const ctx = {
    pipelineDir: dir, projects: [project], label: 'small', actionRoutes: () => ({ appendHistory: async () => true }),
    find: async (id) => ({ state: 'needs-clarification', data: JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'needs-clarification', `${id}.json`), 'utf8')) }),
    provider: { call: async () => { calls.model += 1; return { response: JSON.stringify(replies.shift()) }; } },
    takeAction: async (a) => { calls.delivered.push(a); return deliver(a); },
  };
  const task = recordOf(dir);
  return handleQuestion(task, ctx).then((result) => ({ result, task, ...calls, answer: JSON.parse(task.question.answer && task.question.answer.text ? task.question.answer.text : task.question.answer) }));
}
const FACT = () => [{ answer: 'yes', quote: 'The limit is too low.' }, { answer: 'yes', file: 'src/a.js', line: 2, fact: 'const LIMIT = 7;' }];

test('unset or an unknown value is off: a parked task gives no question', () => {
  assert.equal(triageMode({}), 'off');
  assert.equal(triageMode({ [SWITCH]: 'yes' }), 'off');
  assert.equal(listen(parkedPipeline(null).dir).length, 0);
});

test('a park that is no design question gives no question', () => {
  assert.equal(listen(parkedPipeline('record', 'BLOCKER-TYPE: infra-error').dir).length, 0);
});

test('one open question per parked task, also after a second stall event', () => {
  const { dir } = parkedPipeline('record');
  assert.equal(listen(dir).length, 1);
  assert.equal(listen(dir).length, 1);
});

test('record: the wanted action is written down, nothing is delivered and the parked file is unchanged', async () => {
  const p = parkedPipeline('record');
  listen(p.dir);
  const r = await claim(p.dir, FACT());
  assert.deepEqual([r.model, r.delivered.length, r.task.question.state], [2, 0, 'answered']);
  assert.deepEqual([r.answer.action, r.answer.file, r.answer.line, r.answer.mode], ['answered', 'src/a.js', 2, 'record']);
  assert.equal(fs.readFileSync(p.file, 'utf8'), p.text);
  const rows = fs.readFileSync(path.join(p.dir, LOG_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((x) => [x.taskId, x.mode, x.action]), [['P1', 'record', 'answered']]);
});

test('on: a verified fact is delivered to the parked task as an answer with file and line', async () => {
  const p = parkedPipeline('on');
  listen(p.dir);
  const r = await claim(p.dir, FACT());
  assert.equal(r.result.outcome, 'acted');
  assert.equal(r.delivered.length, 1);
  assert.deepEqual([r.delivered[0].task.id, r.delivered[0].action], ['P1', 'answer']);
  assert.match(r.answer.text, /src\/a\.js:2: const LIMIT = 7;/);
});

test('on: a decision, a suggestion to archive and a refused delivery all close the question and never reach the owner', async () => {
  const cases = [
    [[{ answer: 'yes', quote: 'The limit is too low.' }, { answer: 'no' }], undefined, 'left-parked', 0],
    [[{ answer: 'none', quote: 'The limit is too low.' }], undefined, 'archive-suggested', 0],
    [FACT(), async () => ({ ok: false, reason: 'moved' }), 'left-parked', 1],
  ];
  for (const [replies, deliver, action, delivered] of cases) {
    const p = parkedPipeline('on');
    listen(p.dir);
    const r = await claim(p.dir, replies, deliver);
    assert.deepEqual([r.answer.action, r.delivered.length, r.task.question.state], [action, delivered, 'answered']);
    assert.notEqual(r.task.question.holder, 'owner');
    assert.equal(fs.readFileSync(p.file, 'utf8'), p.text);
  }
});
