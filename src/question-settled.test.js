'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { closeSettled } = require('./question-settled.js');
const { stalledTaskMovedOn } = require('./question.js');
const { start } = require('./stalled-task-question.js');

const ASKED = '2026-12-28T01:00:00.000Z';
const AFTER = '2026-12-28T02:00:00.000Z';
const BEFORE = '2026-12-28T00:00:00.000Z';
const quiet = { log: () => {} };
const LIVE = ['adhoc', 'pending', 'blocked', 'needs-clarification', 'review', 'approved', 'coordinating', 'awaiting-confirm'];

function setup({ folder = 'done', task = { mergedAt: AFTER, terminalDisposition: 'merged' }, title = 'Verdict on critical task: x', holder = 'owner', stalled } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-'));
  const put = (dir, id, data) => {
    fs.mkdirSync(path.join(home, 'queue', dir), { recursive: true });
    fs.writeFileSync(path.join(home, 'queue', dir, `${id}.json`), JSON.stringify(data));
  };
  put(folder, 't1', { id: 't1', history: [], ...task });
  put('questions', 'question-a', {
    id: 'question-a', source: 'role_question', title, history: [], status: 'recorded',
    promptContext: { rawText: `Task: t1\nProject folder: ${home}\nStage: merge` },
    question: { fromRole: 'overseer', chatId: '', holder, state: 'waiting', filedAt: ASKED, since: ASKED, passes: [], answer: null, ...(stalled ? { stalledTask: { id: 't1', project: home } } : {}) },
  });
  return { home, put };
}

const read = (home, dir) => JSON.parse(fs.readFileSync(path.join(home, 'queue', dir, 'question-a.json'), 'utf8'));
const stays = (s) => {
  assert.deepStrictEqual(closeSettled(s.home, quiet), []);
  assert.strictEqual(read(s.home, 'questions').question.state, 'waiting');
};

test('a verdict question closes when its task merged after it was asked, and nothing is answered', () => {
  const s = setup();
  assert.deepStrictEqual(closeSettled(s.home, quiet), ['question-a']);
  const q = read(s.home, 'done').question;
  assert.strictEqual(q.state, 'closed');
  assert.strictEqual(q.answer, null);
  assert.strictEqual(q.closed.reason, 'the task ended: merged');
  assert.strictEqual(fs.existsSync(path.join(s.home, 'queue', 'questions', 'question-a.json')), false);
});

test('a stall question closes when its task was archived as abandoned', () => {
  const s = setup({ folder: path.join('done', '_archived_no_action'), title: 'Stalled critical task: x', stalled: true, task: { terminalDisposition: 'abandoned', history: [{ stage: 'abandoned', at: AFTER }] } });
  assert.deepStrictEqual(closeSettled(s.home, quiet), ['question-a']);
});

test('a question closes when its task ended as a no-op', () => {
  const s = setup({ task: { terminalDisposition: 'noop', history: [{ stage: 'noop', at: AFTER }] } });
  assert.deepStrictEqual(closeSettled(s.home, quiet), ['question-a']);
});

test('the ending takes the latest of the merge time and the history times', () => {
  const s = setup({ task: { mergedAt: BEFORE, terminalDisposition: 'merged', history: [{ stage: 'merged', at: AFTER }] } });
  assert.deepStrictEqual(closeSettled(s.home, quiet), ['question-a']);
  assert.strictEqual(read(s.home, 'done').question.closed.reason, 'the task ended: merged');
});

test('the ending is the merge time when the only time is before the question was asked', () => {
  const s = setup({ task: { mergedAt: BEFORE, terminalDisposition: 'merged', history: [{ stage: 'merged', at: BEFORE }] } });
  stays(s);
});

test('an ending at the moment the question was asked does not close it', () => stays(setup({ task: { mergedAt: BEFORE, terminalDisposition: 'merged', history: [{ stage: 'merged', at: ASKED }] } })));
test('an ending a millisecond after the question was asked closes it', () => {
  const s = setup({ task: { mergedAt: BEFORE, terminalDisposition: 'merged', history: [{ stage: 'merged', at: '2026-12-28T01:00:00.001Z' }] } });
  assert.deepStrictEqual(closeSettled(s.home, quiet), ['question-a']);
});
test('a merge wins over a terminal disposition when both are on the record', () => {
  const s = setup({ task: { mergedAt: AFTER, terminalDisposition: 'abandoned', history: [] } });
  assert.deepStrictEqual(closeSettled(s.home, quiet), ['question-a']);
  assert.strictEqual(read(s.home, 'done').question.closed.reason, 'the task ended: merged');
});

test('a parked task keeps its question', () => stays(setup({ folder: 'needs-clarification', task: {} })));
test('a finished draft that still waits for its merge keeps its question', () => stays(setup({ task: {} })));
test('a question asked after the task had ended stays', () => stays(setup({ task: { mergedAt: BEFORE, terminalDisposition: 'merged' } })));
test('another kind of question stays', () => stays(setup({ title: 'Manager check failed: t1' })));
test('a question a role still holds is left to the lanes', () => stays(setup({ holder: 'ceo' })));

for (const folder of [...LIVE, 'drafting', 'drafting/lane-1']) {
  test(`a task that sits in ${folder} keeps its question`, () => {
    const s = setup();
    s.put(folder, 't1', { id: 't1' });
    stays(s);
  });
}

test('a close sets the question status and writes a history event on the record', () => {
  const s = setup();
  assert.deepStrictEqual(closeSettled(s.home, quiet), ['question-a']);
  const record = read(s.home, 'done');
  assert.strictEqual(record.status, 'closed');
  assert.ok(JSON.stringify(record.history).includes('question-closed'), JSON.stringify(record.history));
});

test('the listener closes it on its pass', () => {
  const s = setup();
  const before = process.env.AGENT_MANAGER_PIPELINE_DIR;
  process.env.AGENT_MANAGER_PIPELINE_DIR = s.home;
  try {
    const listener = start({ homeDir: s.home, projects: [{ pipelineDir: s.home }], watch: () => ({ close() {} }), log: () => {} });
    listener.stop();
    assert.strictEqual(read(s.home, 'done').question.state, 'closed');
  } finally {
    if (before === undefined) delete process.env.AGENT_MANAGER_PIPELINE_DIR; else process.env.AGENT_MANAGER_PIPELINE_DIR = before;
  }
});

test('a parked task that was answered and requeued from the dashboard counts as moved on', () => {
  const data = { history: [{ stage: 'needs-clarification-resolved', at: AFTER }] };
  assert.strictEqual(stalledTaskMovedOn({ folder: 'needs-clarification', lastHistoryAt: ASKED }, { data, state: 'adhoc' }).moved, true);
});

test('a close that fails is logged, throws nothing, and works on the next pass', () => {
  const s = setup();
  const questions = require('./question.js');
  const place = questions.place;
  const lines = [];
  questions.place = () => { throw new Error('disk full'); };
  try {
    assert.deepStrictEqual(closeSettled(s.home, { log: (m) => lines.push(m) }), []);
  } finally {
    questions.place = place;
  }
  assert.match(lines.join('\n'), /question-a not closed \(disk full\)/);
  assert.strictEqual(read(s.home, 'questions').question.state, 'waiting');
  assert.deepStrictEqual(closeSettled(s.home, quiet), ['question-a']);
});
