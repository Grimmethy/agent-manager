'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fault = require('../src/question-fault.js');
const questions = require('../src/question.js');
const concerns = require('../src/concern.js');

// A pipeline folder of its own; the dispatch queue is a stand-in, so nothing live is touched.
function setup(t) {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-fault-'));
  t.after(() => fs.rmSync(pipelineDir, { recursive: true, force: true }));
  for (const d of ['pending', 'questions', 'done', 'concerns', 'blocked']) fs.mkdirSync(path.join(pipelineDir, 'queue', d), { recursive: true });
  const queued = [];
  const opts = { pipelineDir, workerRegistered: () => true, enqueue: (r) => queued.push(r.id), dequeue: () => {} };
  const record = (id, holder = 'dev-manager') => ({
    id, source: 'role_question', title: id, history: [], status: 'recorded', terminalDisposition: 'recorded', promptContext: { rawText: 'q' },
    question: { fromRole: 'developer', chatId: '', holder, state: 'waiting', passes: [], answer: null, stalledTask: { id: 'adhoc-x-1', critical: true } },
  });
  const hold = (task, cause, kind = 'call') => {
    fault.holdOnFault(task, { kind, cause }, { pipelineDir, concernOpts: opts });
    const file = path.join(pipelineDir, 'queue', 'done', `${task.id}.json`);
    fs.writeFileSync(file, JSON.stringify(task));
    return questions.settle(file, opts);
  };
  const where = (id) => ['pending', 'questions', 'done'].filter((d) => fs.existsSync(path.join(pipelineDir, 'queue', d, `${id}.json`)));
  const read = (id) => JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', where(id)[0], `${id}.json`), 'utf8'));
  return { pipelineDir, opts, record, hold, where, read, queued };
}

test('a held question keeps its holder and state and waits where no lane claims it', (t) => {
  const s = setup(t);
  s.hold(s.record('question-a'), 'claude call failed: no token');
  assert.deepEqual(s.where('question-a'), ['questions']);
  const q = s.read('question-a').question;
  assert.deepEqual([q.holder, q.state, q.passes.length, q.held.cause], ['dev-manager', 'waiting', 0, 'claude call failed: no token']);
  assert.ok(!s.queued.includes('question-a'));
  assert.equal(questions.listOpen(s.opts).find((x) => x.id === 'question-a').held.kind, 'call');
});

test('one cause is one open concern; another cause, or the same one after it was closed, is a new one', (t) => {
  const s = setup(t);
  s.hold(s.record('question-a'), 'cause one');
  s.hold(s.record('question-b'), 'cause one');
  const open = concerns.list(s.pipelineDir);
  assert.equal(open.length, 1);
  assert.match(open[0].body, /question-a/);
  assert.equal(open[0].premium, true);
  assert.equal(s.read('question-b').question.held.concern, open[0].id);
  s.hold(s.record('question-c'), 'cause two');
  assert.equal(concerns.list(s.pipelineDir).length, 2);
  concerns.act(s.pipelineDir, open[0].id, { action: 'drop', reason: 'fixed' }, 'owner', s.opts);
  fs.renameSync(path.join(s.pipelineDir, 'queue', 'done', `${open[0].id}.json`), path.join(s.pipelineDir, 'queue', 'done', `${open[0].id}-old.json`));
  s.hold(s.record('question-d'), 'cause one');
  assert.equal(concerns.list(s.pipelineDir).filter((c) => c.where !== 'done').length, 2);
});

test('calls that work again release the call holds only; a lane start releases every hold', (t) => {
  const s = setup(t);
  s.hold(s.record('question-a'), 'claude call failed: x');
  s.hold(s.record('question-b'), 'project not registered: /p', 'project');
  assert.deepEqual(fault.callsWorkAgain(s.opts), ['question-a']);
  assert.deepEqual([s.where('question-a'), s.where('question-b')], [['pending'], ['questions']]);
  assert.equal(s.read('question-a').question.held, undefined);
  assert.ok(s.queued.includes('question-a'));
  assert.deepEqual(questions.release(s.opts), ['question-b']);
  assert.deepEqual(s.where('question-b'), ['pending']);
  assert.equal(s.read('question-b').question.held, undefined);
});

test('a lane start leaves a question the owner holds where it is', (t) => {
  const s = setup(t);
  const file = path.join(s.pipelineDir, 'queue', 'questions', 'question-o.json');
  fs.writeFileSync(file, JSON.stringify(s.record('question-o', 'owner')));
  assert.deepEqual(questions.release(s.opts), []);
  assert.deepEqual(s.where('question-o'), ['questions']);
});

test('an answer or a pass up on a held question ends the hold', (t) => {
  const s = setup(t);
  s.hold(s.record('question-a'), 'claude call failed: x');
  const task = s.read('question-a');
  questions.decide(task, { action: 'up', reason: 'r' }, { by: 'dev-manager' });
  assert.equal(task.question.held, undefined);
  assert.equal(task.question.holder, 'ceo');
});

test('a report that cannot be written still holds the question, and says so on the record', (t) => {
  const s = setup(t);
  const task = s.record('question-a');
  t.mock.method(console, 'error', () => {});
  fault.holdOnFault(task, { kind: 'call', cause: 'c' }, { pipelineDir: s.pipelineDir, concerns: { list: () => { throw new Error('disk gone'); } } });
  assert.equal(task.question.held.cause, 'c');
  assert.ok(task.history.some((h) => h.stage === 'question-held-not-reported' && /disk gone/.test(h.detail)));
});

test('one cause has one text whatever the numbers and the output of the call are', () => {
  const failed = (n) => new Error(`claude -p failed: exit=${n} signal=null stdout: {"duration_ms":${n}}`);
  assert.equal(fault.causeOf(failed(1)), fault.causeOf(failed(23)));
  assert.doesNotMatch(fault.causeOf(failed(1)), /duration/);
  const auth = (d) => Object.assign(new Error(`Claude authentication failed: ${d}`), { kind: 'credentials' });
  assert.equal(fault.causeOf(auth('a')), fault.causeOf(auth('b')));
});
