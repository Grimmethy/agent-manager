'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const questions = require('./question.js');

const DIRS = ['pending', 'questions', 'blocked', 'done'];

// A scratch pipeline with a stand-in dispatch queue, so no test reaches the live one.
function sandbox({ worker = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-'));
  assert.ok(dir.startsWith(os.tmpdir() + path.sep), 'the scratch pipeline must be a temp folder');
  const queued = [];
  const opts = {
    pipelineDir: dir,
    workerRegistered: () => worker,
    enqueue: (r) => queued.push(r.id),
    dequeue: (id) => {
      for (let i = queued.length - 1; i >= 0; i -= 1) {
        if (queued[i] === id) queued.splice(i, 1);
      }
    },
  };
  const where = (id) => DIRS.filter((d) => fs.existsSync(path.join(dir, 'queue', d, `${id}.json`)));
  const read = (d, id) => JSON.parse(fs.readFileSync(path.join(dir, 'queue', d, `${id}.json`), 'utf8'));
  return { dir, queued, opts, where, read };
}

const ask = (box, extra = {}) => questions.fileQuestion({
  fromRole: 'developer',
  chatId: 'chat-7',
  title: 'Which port',
  body: 'Which port should the page use?',
  ...extra,
}, box.opts);

const STALL = { id: 'ff-6', project: 'p', stage: 'review', reason: 'did NOT finish in the review budget', critical: true, folder: 'review', lastHistoryAt: '2026-12-01T10:00:00.000Z' };

test('a stalled-task question whose quoted review text says review budget is not filed as money', () => {
  const box = sandbox();
  const r = ask(box, { title: 'Design question for ff-6', body: 'did NOT finish in the review budget; the review budget ran out', stalledTask: STALL });
  assert.notStrictEqual(r.question.kind, 'money');
});

test('a question whose own words ask about paying for a service is still money', () => {
  const box = sandbox();
  const r = ask(box, { title: 'Hosting', body: 'Should we pay $20 a month for the hosting service?' });
  assert.strictEqual(r.question.kind, 'money');
});

test('a kind passed in by the filer on a stalled-task question is kept', () => {
  const box = sandbox();
  const r = ask(box, { title: 'Design question for ff-6', body: 'review budget', kind: 'scope', stalledTask: STALL });
  assert.strictEqual(r.question.kind, 'scope');
});

test('a stalled-task question whose asker words are about money is still money', () => {
  const box = sandbox();
  const r = ask(box, { title: 'Should we pay for the review budget', body: 'did NOT finish in the review budget', stalledTask: STALL });
  assert.strictEqual(r.question.kind, 'money');
});

const ledgerFile = (box) => path.join(box.dir, 'instances', 'question-answers.ndjson');
const ledgerLines = (box) => (fs.existsSync(ledgerFile(box)) ? fs.readFileSync(ledgerFile(box), 'utf8').split('\n').filter((l) => l.trim()) : []);

test('answering through change saves one ledger line naming the answerer', () => {
  const box = sandbox();
  const r = ask(box);
  questions.answerQuestion(r.id, { by: 'owner', answer: '7420' }, box.opts);
  const lines = ledgerLines(box);
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(JSON.parse(lines[0]).by, 'owner');
  assert.strictEqual(JSON.parse(lines[0]).answer, '7420');
});

test('answering through settle saves one ledger line, not two, when change already saved it', () => {
  const box = sandbox();
  const r = ask(box);
  questions.answerQuestion(r.id, { by: 'owner', answer: '7420' }, box.opts);
  questions.settle(path.join(box.dir, 'queue', 'done', `${r.id}.json`), box.opts);
  assert.strictEqual(ledgerLines(box).length, 1);
});

test('settle saves the ledger line for an answer that change did not save', () => {
  const box = sandbox();
  const r = ask(box);
  const rec = box.read('pending', r.id);
  questions.decide(rec, { action: 'answer', answer: 'Use 7420.' }, { by: 'owner' });
  const done = path.join(box.dir, 'queue', 'done', `${r.id}.json`);
  fs.mkdirSync(path.dirname(done), { recursive: true });
  fs.writeFileSync(done, JSON.stringify(rec));
  fs.rmSync(path.join(box.dir, 'queue', 'pending', `${r.id}.json`));
  questions.settle(done, box.opts);
  const lines = ledgerLines(box);
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(JSON.parse(lines[0]).answer, 'Use 7420.');
});

test('settling a question still waiting saves no ledger line', () => {
  const box = sandbox();
  const r = ask(box);
  const rec = box.read('pending', r.id);
  const done = path.join(box.dir, 'queue', 'done', `${r.id}.json`);
  fs.mkdirSync(path.dirname(done), { recursive: true });
  fs.writeFileSync(done, JSON.stringify(rec));
  fs.rmSync(path.join(box.dir, 'queue', 'pending', `${r.id}.json`));
  questions.settle(done, box.opts);
  assert.strictEqual(ledgerLines(box).length, 0);
});

test('settling a closed question saves no ledger line', () => {
  const box = sandbox();
  const r = ask(box);
  questions.closeQuestion(r.id, { by: 'owner', reason: 'duplicate' }, box.opts);
  questions.settle(path.join(box.dir, 'queue', 'done', `${r.id}.json`), box.opts);
  assert.strictEqual(ledgerLines(box).length, 0);
});

test('two answers are two ledger lines, in the order they were given', () => {
  const box = sandbox();
  const first = ask(box, { title: 'Port one' });
  const second = ask(box, { title: 'Port two' });
  questions.answerQuestion(first.id, { by: 'owner', answer: '7420' }, box.opts);
  questions.answerQuestion(second.id, { by: 'owner', answer: '8080' }, box.opts);
  const lines = ledgerLines(box).map((l) => JSON.parse(l));
  assert.strictEqual(lines.length, 2);
  assert.strictEqual(lines[0].answer, '7420');
  assert.strictEqual(lines[1].answer, '8080');
});

test('passing a question up leaves no ledger line', () => {
  const box = sandbox();
  const r = ask(box);
  questions.passUp(r.id, { by: 'dev-manager', reason: 'unsure' }, box.opts);
  assert.strictEqual(ledgerLines(box).length, 0);
});

test('an unwritable ledger does not stop the answer: it stays answered and one log line is written', () => {
  const box = sandbox();
  const r = ask(box);
  fs.mkdirSync(ledgerFile(box), { recursive: true });
  const logged = [];
  const realError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    questions.answerQuestion(r.id, { by: 'owner', answer: '7420' }, box.opts);
  } finally {
    console.error = realError;
  }
  assert.strictEqual(box.read('done', r.id).question.state, 'answered');
  assert.strictEqual(logged.length, 1);
});

test('a developer question is held by the dev manager, in pending/ with a dispatch entry', () => {
  const box = sandbox();
  const r = ask(box);
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  assert.deepStrictEqual(box.queued, [r.id]);
  const saved = box.read('pending', r.id);
  assert.strictEqual(saved.source, 'role_question');
  assert.strictEqual(saved.promptContext.rawText, 'Which port should the page use?');
  assert.strictEqual(saved.question.fromRole, 'developer');
  assert.strictEqual(saved.question.chatId, 'chat-7');
  assert.strictEqual(saved.question.holder, 'dev-manager');
  assert.strictEqual(saved.question.since, saved.question.filedAt);
  assert.ok(!Number.isNaN(Date.parse(saved.question.since)));
  assert.deepStrictEqual(saved.question.passes, []);
  assert.strictEqual(saved.question.answer, null);
});

test('a role with no manager line is routed to the ceo and its gap is recorded; cletus is routed to its handler with no gap', () => {
  const box = sandbox();
  const gap = ask(box, { fromRole: 'unlisted-role' });
  const savedGap = box.read('pending', gap.id);
  assert.strictEqual(savedGap.question.holder, 'ceo');
  assert.strictEqual(JSON.stringify(savedGap.history).split('chain-gap').length - 1, 1);
  const cletus = ask(box, { fromRole: 'cletus' });
  const savedCletus = box.read('pending', cletus.id);
  assert.strictEqual(savedCletus.question.holder, 'cletus-handler');
  assert.strictEqual(JSON.stringify(savedCletus.history).includes('chain-gap'), false);
});

test('with no worker registered nothing reaches pending/ or the dispatch queue', () => {
  const box = sandbox({ worker: false });
  const r = ask(box);
  assert.deepStrictEqual(box.where(r.id), ['questions']);
  assert.deepStrictEqual(box.queued, []);
});

test('by default a lane is offered the question only when the registry has a role_question worker', () => {
  const box = sandbox();
  delete box.opts.workerRegistered;
  const r = ask(box);
  require('./concern-handler.js');
  const registered = require('./script-handler-registry.js').getScriptHandler('role_question') !== undefined;
  assert.deepStrictEqual(box.where(r.id), [registered ? 'pending' : 'questions']);
  assert.deepStrictEqual(box.queued, registered ? [r.id] : []);
});

test('release offers the held questions to the lanes once a worker exists', () => {
  const box = sandbox({ worker: false });
  const held = ask(box);
  const owners = ask(box, { fromRole: 'ceo', title: 'For the owner' });
  assert.deepStrictEqual(questions.release(box.opts), []);
  box.opts.workerRegistered = () => true;
  assert.deepStrictEqual(questions.release(box.opts), [held.id]);
  assert.deepStrictEqual(box.where(held.id), ['pending']);
  assert.deepStrictEqual(box.where(owners.id), ['questions']);
  assert.deepStrictEqual(box.queued, [held.id]);
});

test('a role with no manager asks the ceo', () => {
  const box = sandbox();
  assert.strictEqual(ask(box, { fromRole: 'marketing' }).question.holder, 'ceo');
});

test('passing up moves to the next holder and keeps who, why and the recommendation', () => {
  const box = sandbox();
  const r = ask(box);
  const first = questions.passUp(r.id, { by: 'dev-manager (local)', reason: 'no written rule', recommendation: 'use 7420' }, box.opts);
  assert.strictEqual(first.question.holder, 'ceo');
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  assert.deepStrictEqual(box.queued, [r.id]);
  const second = questions.passUp(r.id, { by: 'ceo (local)', reason: 'a product choice' }, box.opts);
  assert.strictEqual(second.question.holder, 'owner');
  const passes = box.read('questions', r.id).question.passes;
  assert.strictEqual(passes.length, 2);
  assert.strictEqual(passes[0].by, 'dev-manager (local)');
  assert.strictEqual(passes[0].from, 'dev-manager');
  assert.strictEqual(passes[0].to, 'ceo');
  assert.strictEqual(passes[0].reason, 'no written rule');
  assert.strictEqual(passes[0].recommendation, 'use 7420');
  assert.strictEqual(passes[1].from, 'ceo');
  assert.strictEqual(passes[1].to, 'owner');
  assert.strictEqual(passes[1].recommendation, '');
  assert.strictEqual(second.question.since, passes[1].at);
});

test('since moves to the time of the pass while filedAt stays', () => {
  const box = sandbox();
  const r = ask(box);
  const file = path.join(box.dir, 'queue', 'pending', `${r.id}.json`);
  const saved = box.read('pending', r.id);
  saved.question.filedAt = '2026-01-01T00:00:00.000Z';
  saved.question.since = '2026-01-01T00:00:00.000Z';
  fs.writeFileSync(file, JSON.stringify(saved));
  const passed = questions.passUp(r.id, { by: 'dev-manager', reason: 'unsure' }, box.opts);
  assert.strictEqual(passed.question.filedAt, '2026-01-01T00:00:00.000Z');
  assert.notStrictEqual(passed.question.since, '2026-01-01T00:00:00.000Z');
});

test('a question the owner holds is never in pending/ and never has a dispatch entry', () => {
  const box = sandbox();
  const r = ask(box, { fromRole: 'ceo' });
  assert.strictEqual(r.question.holder, 'owner');
  assert.deepStrictEqual(box.where(r.id), ['questions']);
  assert.deepStrictEqual(box.queued, []);
});

test('passing to the owner takes the question out of the lanes', () => {
  const box = sandbox();
  const r = ask(box, { fromRole: 'marketing' });
  assert.deepStrictEqual(box.queued, [r.id]);
  questions.passUp(r.id, { by: 'ceo', reason: 'money' }, box.opts);
  assert.deepStrictEqual(box.where(r.id), ['questions']);
  assert.deepStrictEqual(box.queued, []);
});

test('only the owner answers a question the owner holds, and nobody passes it higher', () => {
  const box = sandbox();
  const r = ask(box, { fromRole: 'ceo' });
  assert.throws(() => questions.answerQuestion(r.id, { by: 'ceo', answer: 'yes' }, box.opts), /only the owner answers/);
  assert.throws(() => questions.passUp(r.id, { by: 'owner', reason: 'x' }, box.opts), /nobody above/);
  assert.strictEqual(box.read('questions', r.id).question.state, 'waiting');
  const done = questions.answerQuestion(r.id, { by: 'owner', answer: 'yes' }, box.opts);
  assert.strictEqual(done.question.answer.by, 'owner');
});

test('the owner may answer a question another role holds', () => {
  const box = sandbox();
  const r = ask(box);
  const done = questions.answerQuestion(r.id, { by: 'owner', answer: '7420' }, box.opts);
  assert.strictEqual(done.question.state, 'answered');
});

test('an answered record stays on disk in done/ with the answer and who gave it', () => {
  const box = sandbox();
  const r = ask(box);
  questions.answerQuestion(r.id, { by: 'dev-manager (local)', answer: 'Use 7420.' }, box.opts);
  assert.deepStrictEqual(box.where(r.id), ['done']);
  assert.deepStrictEqual(box.queued, []);
  const saved = box.read('done', r.id);
  assert.strictEqual(saved.status, 'answered');
  assert.strictEqual(saved.question.answer.text, 'Use 7420.');
  assert.strictEqual(saved.question.answer.by, 'dev-manager (local)');
  assert.ok(!Number.isNaN(Date.parse(saved.question.answer.at)));
  assert.deepStrictEqual(questions.listOpen(box.opts), []);
});

test('an answered question cannot be answered or passed up again', () => {
  const box = sandbox();
  const r = ask(box);
  questions.answerQuestion(r.id, { by: 'owner', answer: 'first' }, box.opts);
  assert.throws(() => questions.answerQuestion(r.id, { by: 'owner', answer: 'second' }, box.opts), /already answered/);
  assert.throws(() => questions.passUp(r.id, { by: 'owner', reason: 'x' }, box.opts), /already answered/);
  assert.strictEqual(box.read('done', r.id).question.answer.text, 'first');
});

test('the owner closes a question they hold: kept in done/ with the reason, gone from the list, no dispatch entry', () => {
  const box = sandbox();
  const r = ask(box, { fromRole: 'ceo' });
  assert.deepStrictEqual(box.where(r.id), ['questions']);
  questions.closeQuestion(r.id, { by: 'owner', reason: ' a test question ' }, box.opts);
  assert.deepStrictEqual(box.where(r.id), ['done']);
  const saved = box.read('done', r.id);
  assert.strictEqual(saved.status, 'closed');
  assert.strictEqual(saved.question.state, 'closed');
  assert.strictEqual(saved.question.closed.reason, 'a test question');
  assert.strictEqual(saved.question.closed.by, 'owner');
  assert.ok(!Number.isNaN(Date.parse(saved.question.closed.at)));
  assert.strictEqual(saved.question.answer, null);
  assert.strictEqual(saved.question.delivery, undefined, 'the chat is sent no answer');
  assert.strictEqual(saved.history[saved.history.length - 1].stage, 'question-closed');
  assert.deepStrictEqual(questions.listOpen(box.opts), []);
});

test('closing a question a role holds takes it out of the lanes, and release leaves it in done/', () => {
  const box = sandbox();
  const r = ask(box);
  assert.deepStrictEqual(box.queued, [r.id]);
  questions.closeQuestion(r.id, { by: 'owner', reason: 'duplicate' }, box.opts);
  assert.deepStrictEqual(box.queued, []);
  assert.deepStrictEqual(questions.release(box.opts), []);
  assert.deepStrictEqual(box.where(r.id), ['done']);
});

test('only the owner closes, a reason is needed, and a closed question takes nothing more', () => {
  const box = sandbox();
  const r = ask(box);
  assert.throws(() => questions.closeQuestion(r.id, { by: 'dev-manager', reason: 'x' }, box.opts), /only the owner closes/);
  assert.throws(() => questions.closeQuestion(r.id, { by: 'owner', reason: '  ' }, box.opts), /reason is required/);
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  questions.closeQuestion(r.id, { by: 'owner', reason: 'first' }, box.opts);
  assert.throws(() => questions.answerQuestion(r.id, { by: 'owner', answer: 'y' }, box.opts), /already closed/);
  assert.throws(() => questions.passUp(r.id, { by: 'owner', reason: 'y' }, box.opts), /already closed/);
  assert.throws(() => questions.closeQuestion(r.id, { by: 'owner', reason: 'second' }, box.opts), /already closed/);
  assert.strictEqual(box.read('done', r.id).question.closed.reason, 'first');
});

test('the close command of the CLI closes the question in the pipeline dir it is given', () => {
  const box = sandbox();
  const r = ask(box);
  const env = {
    ...process.env,
    AGENT_MANAGER_PIPELINE_DIR: box.dir,
    AGENT_MANAGER_DISPATCH_ENQUEUE: 'off',
    AGENT_MANAGER_DISPATCH_QUEUE: path.join(box.dir, 'dispatch.json'),
    AGENT_MANAGER_CHAT_PLUGIN_URL: '',
  };
  const argument = JSON.stringify({ id: r.id, by: 'owner', reason: 'from the command' });
  execFileSync('node', [path.join(__dirname, 'question.js'), 'close', argument], { env });
  assert.strictEqual(box.read('done', r.id).question.closed.reason, 'from the command');
});

test('missing words are refused and nothing changes', () => {
  const box = sandbox();
  assert.throws(() => ask(box, { fromRole: ' ' }), /fromRole is required/);
  assert.throws(() => ask(box, { title: '' }), /title is required/);
  assert.throws(() => ask(box, { body: '' }), /body is required/);
  assert.throws(() => ask(box, { fromRole: 'owner' }), /nobody to ask/);
  assert.deepStrictEqual(questions.listOpen(box.opts), []);
  const r = ask(box);
  assert.throws(() => questions.answerQuestion(r.id, { answer: 'x' }, box.opts), /by is required/);
  assert.throws(() => questions.answerQuestion(r.id, { by: 'owner' }, box.opts), /answer is required/);
  assert.throws(() => questions.passUp(r.id, { by: 'dev-manager' }, box.opts), /reason is required/);
  assert.strictEqual(box.read('pending', r.id).question.holder, 'dev-manager');
  assert.throws(() => questions.decide(box.read('pending', r.id), { action: 'drop' }, { by: 'owner' }), /unknown action/);
});

test('fileQuestion keeps topFeature true and a whole-number rank on stalledTask', () => {
  const box = sandbox();
  const base = { id: 'T-1', project: box.dir, stage: 'implement', reason: 'blocked', critical: false };
  const kept = ask(box, { stalledTask: { ...base, topFeature: true, rank: 3 } });
  const st = box.read('pending', kept.id).question.stalledTask;
  assert.strictEqual(st.topFeature, true);
  assert.strictEqual(st.rank, 3);
});

test('fileQuestion leaves topFeature and rank out when they are not true or a whole number', () => {
  const box = sandbox();
  const base = { id: 'T-2', project: box.dir, stage: 'implement', reason: 'blocked', critical: true };
  const plain = ask(box, { stalledTask: base });
  const st = box.read('pending', plain.id).question.stalledTask;
  assert.strictEqual('topFeature' in st, false);
  assert.strictEqual('rank' in st, false);
  const odd = ask(box, { stalledTask: { ...base, topFeature: false, rank: 2.5 } });
  const st2 = box.read('pending', odd.id).question.stalledTask;
  assert.strictEqual('topFeature' in st2, false);
  assert.strictEqual('rank' in st2, false);
});

test('a background task has no chat and is filed with an empty chat id', () => {
  const box = sandbox();
  assert.strictEqual(ask(box, { chatId: undefined }).question.chatId, '');
});

test('a current holder answers under its own name and chat id, and a second answer leaves the record unchanged', () => {
  const box = sandbox();
  const r = ask(box, { fromRole: 'reviewer', kind: 'naming', title: 'Which name to use' });
  assert.strictEqual(r.question.holder, 'developer');
  questions.answerQuestion(r.id, { holder: 'developer', chatId: 'chat-9', text: 'Use 7420.' }, box.opts);
  const file = path.join(box.dir, 'queue', 'done', `${r.id}.json`);
  const saved = box.read('done', r.id);
  assert.strictEqual(saved.question.answer.by, 'developer');
  assert.strictEqual(saved.question.answer.chatId, 'chat-9');
  assert.strictEqual(saved.question.answer.text, 'Use 7420.');
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => questions.answerQuestion(r.id, { holder: 'developer', chatId: 'chat-9', text: 'second' }, box.opts), /already answered/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
});

test('a question marked money stays owner-only after a pass-up, so a role answer is refused', () => {
  const box = sandbox();
  const r = ask(box, { kind: 'money' });
  questions.passUp(r.id, { holder: 'dev-manager', chatId: 'chat-7' }, box.opts);
  assert.strictEqual(box.read('pending', r.id).question.holder, 'ceo');
  assert.throws(() => questions.answerQuestion(r.id, { holder: 'ceo', chatId: 'c', text: 'yes' }, box.opts), /owner-only kind \(money\)/);
  assert.strictEqual(box.read('pending', r.id).question.state, 'waiting');
});

test('a question filed with no kind takes the kind its words give (design here, owner-only), and a role may still pass it up', () => {
  const box = sandbox();
  const r = ask(box);
  assert.throws(() => questions.answerQuestion(r.id, { holder: 'dev-manager', chatId: 'c', text: 'yes' }, box.opts), /owner-only kind \(design\)/);
  const passed = questions.passUp(r.id, { holder: 'dev-manager', chatId: 'c' }, box.opts);
  assert.strictEqual(passed.question.holder, 'ceo');
});

test('a question filed with a kind a role may settle records the holder answer', () => {
  const box = sandbox();
  const r = ask(box, { kind: 'naming', title: 'Which name to use' });
  const done = questions.answerQuestion(r.id, { holder: 'dev-manager', chatId: 'chat-9', text: 'Call it page-port.' }, box.opts);
  assert.strictEqual(done.question.state, 'answered');
  assert.strictEqual(done.question.answer.by, 'dev-manager');
  assert.strictEqual(done.question.answer.text, 'Call it page-port.');
});

test('a question filed with no kind is marked with the kind its words give, and a money question refuses a role answer', () => {
  const box = sandbox();
  const r = ask(box, { title: 'Which price', body: 'Which price should the invoice show?' });
  assert.strictEqual(box.read('pending', r.id).question.kind, 'money');
  assert.throws(() => questions.answerQuestion(r.id, { holder: 'dev-manager', chatId: 'c', text: 'yes' }, box.opts), /owner-only kind \(money\)/);
});

test('a deletion question filed with no kind refuses a role answer as owner-only', () => {
  const box = sandbox();
  const r = ask(box, { title: 'May I delete the old folder', body: 'May I delete the old folder?' });
  assert.throws(() => questions.answerQuestion(r.id, { holder: 'dev-manager', chatId: 'c', text: 'yes' }, box.opts), /owner-only kind \(deletion\)/);
});

test('a money question passed up with another kind still refuses a role answer', () => {
  const box = sandbox();
  const r = ask(box, { title: 'Which price', body: 'Which price should the invoice show?' });
  const saved = box.read('pending', r.id);
  questions.decide(saved, { action: 'up', reason: 'a naming pass', kind: 'naming' }, { by: 'dev-manager' });
  fs.writeFileSync(path.join(box.dir, 'queue', 'pending', `${r.id}.json`), JSON.stringify(saved));
  assert.throws(() => questions.answerQuestion(r.id, { holder: 'ceo', chatId: 'c', text: 'yes' }, box.opts), /owner-only kind \(money\)/);
});

test('a question about a name, filed with no kind, records the holder answer', () => {
  const box = sandbox();
  const r = ask(box, { title: 'Which name fits this test file', body: 'Which name fits this test file?' });
  questions.answerQuestion(r.id, { holder: 'dev-manager', chatId: 'c', text: 'page-port' }, box.opts);
  assert.strictEqual(box.read('done', r.id).question.answer.text, 'page-port');
});

test('filing with an unknown kind is refused, and filing without one keeps the record as before', () => {
  const box = sandbox();
  assert.throws(() => ask(box, { kind: 'nonsense' }), /unknown kind "nonsense".*known kinds: .*money/);
  const plain = ask(box);
  assert.strictEqual(box.read('pending', plain.id).question.kind, 'design');
});

test('a wrong holder is refused, the current holder is named, and the owner is not a holder', () => {
  const box = sandbox();
  const r = ask(box, { fromRole: 'reviewer' });
  assert.throws(() => questions.answerQuestion(r.id, { holder: 'developer:some-entry', chatId: 'c', text: 'y' }, box.opts), /held by developer$/);
  assert.throws(() => questions.passUp(r.id, { holder: 'dev-manager', chatId: 'c' }, box.opts), /held by developer$/);
  assert.throws(() => questions.answerQuestion(r.id, { holder: 'owner', chatId: 'c', text: 'y' }, box.opts), /not a holder/);
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  assert.strictEqual(box.read('pending', r.id).question.state, 'waiting');
});

test('an owner-only kind cannot be answered by a holder but can be passed up to dev-manager', () => {
  const box = sandbox();
  const r = ask(box, { fromRole: 'reviewer' });
  const file = path.join(box.dir, 'queue', 'pending', `${r.id}.json`);
  const saved = box.read('pending', r.id);
  saved.question.passes.push({ at: '2026-01-01T00:00:00.000Z', by: 'reviewer', from: 'reviewer', to: 'developer', reason: 'money', recommendation: '', kind: 'money' });
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.throws(() => questions.answerQuestion(r.id, { holder: 'developer', chatId: 'c', text: 'yes' }, box.opts), /owner-only kind/);
  assert.strictEqual(box.read('pending', r.id).question.state, 'waiting');
  const passed = questions.passUp(r.id, { holder: 'developer', chatId: 'c' }, box.opts);
  assert.strictEqual(passed.question.holder, 'dev-manager');
  const after = box.read('pending', r.id);
  assert.strictEqual(after.question.holder, 'dev-manager');
  assert.strictEqual(after.question.passes[1].by, 'developer');
  assert.strictEqual(after.question.passes[1].chatId, 'c');
});

test('a bad or unknown id is refused', () => {
  const box = sandbox();
  assert.throws(() => questions.answerQuestion('../x', { by: 'owner', answer: 'y' }, box.opts), /bad id/);
  assert.throws(() => questions.answerQuestion('question-none-1', { by: 'owner', answer: 'y' }, box.opts), /not open to change/);
});

test('a question a lane holds is listed as working and cannot be changed by a person', () => {
  const box = sandbox();
  const r = ask(box);
  const lane = path.join(box.dir, 'queue', 'drafting', 'worker-1');
  fs.mkdirSync(lane, { recursive: true });
  fs.renameSync(path.join(box.dir, 'queue', 'pending', `${r.id}.json`), path.join(lane, `${r.id}.json`));
  assert.strictEqual(questions.listOpen(box.opts)[0].where, 'working');
  assert.throws(() => questions.answerQuestion(r.id, { by: 'owner', answer: 'y' }, box.opts), /not open to change/);
});

test('the list shows holder and since, oldest first', () => {
  const box = sandbox();
  const a = ask(box, { title: 'first' });
  const b = ask(box, { title: 'second', fromRole: 'ceo' });
  const file = path.join(box.dir, 'queue', 'questions', `${b.id}.json`);
  const saved = box.read('questions', b.id);
  saved.question.filedAt = '2026-01-01T00:00:00.000Z';
  fs.writeFileSync(file, JSON.stringify(saved));
  const list = questions.listOpen(box.opts);
  assert.deepStrictEqual(list.map((q) => q.id), [b.id, a.id]);
  assert.strictEqual(list[0].holder, 'owner');
  assert.strictEqual(list[1].holder, 'dev-manager');
  assert.ok(list[1].since);
});

test('a record that cannot be read is named by the same list call, and a change to it says why', () => {
  const box = sandbox();
  const good = ask(box);
  const folder = path.join(box.dir, 'queue', 'questions');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'question-broken-1.json'), '{ not json');
  fs.writeFileSync(path.join(folder, 'question-wrong-2.json'), '{"source":"adhoc"}');
  const list = questions.listOpen(box.opts);
  assert.deepStrictEqual(list.filter((q) => q.unreadable).map((q) => q.id).sort(), ['question-broken-1', 'question-wrong-2']);
  assert.ok(list.every((q) => !q.unreadable || q.reason));
  assert.ok(list.some((q) => q.id === good.id));
  assert.throws(() => questions.answerQuestion('question-broken-1', { by: 'owner', answer: 'y' }, box.opts), /cannot read/);
});

test('a queue folder that cannot be listed is an error, not an empty list', () => {
  const box = sandbox();
  fs.mkdirSync(path.join(box.dir, 'queue'), { recursive: true });
  fs.writeFileSync(path.join(box.dir, 'queue', 'questions'), 'a file where a folder belongs');
  assert.throws(() => questions.listOpen(box.opts), /ENOTDIR/);
});

test('a blocked question is listed with the reason and can still be answered', () => {
  const box = sandbox();
  const r = ask(box);
  const saved = box.read('pending', r.id);
  saved.blockedReason = 'the reply was not valid';
  fs.mkdirSync(path.join(box.dir, 'queue', 'blocked'), { recursive: true });
  fs.writeFileSync(path.join(box.dir, 'queue', 'blocked', `${r.id}.json`), JSON.stringify(saved));
  fs.rmSync(path.join(box.dir, 'queue', 'pending', `${r.id}.json`));
  assert.strictEqual(questions.listOpen(box.opts)[0].stuck, 'the reply was not valid');
  questions.answerQuestion(r.id, { by: 'owner', answer: 'y' }, box.opts);
  assert.deepStrictEqual(box.where(r.id), ['done']);
  assert.strictEqual(box.read('done', r.id).blockedReason, undefined);
});

test('settle puts a passed-up record back from done/, and an unsettled one stays listed', () => {
  const box = sandbox();
  const r = ask(box);
  const record = box.read('pending', r.id);
  questions.decide(record, { action: 'up', reason: 'unsure' }, { by: 'dev-manager' });
  record.terminalDisposition = 'recorded';
  const done = path.join(box.dir, 'queue', 'done', `${r.id}.json`);
  fs.mkdirSync(path.dirname(done), { recursive: true });
  fs.writeFileSync(done, JSON.stringify(record));
  fs.rmSync(path.join(box.dir, 'queue', 'pending', `${r.id}.json`));
  assert.strictEqual(questions.listOpen(box.opts)[0].holder, 'ceo');
  questions.settle(done, box.opts);
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  assert.strictEqual(box.read('pending', r.id).terminalDisposition, undefined);
});

test('a dispatch queue failure does not lose the question', () => {
  const box = sandbox();
  box.opts.enqueue = () => { throw new Error('lock'); };
  const r = ask(box);
  assert.deepStrictEqual(box.where(r.id), ['pending']);
});

test('the command line files, lists, passes up and answers, printing JSON', () => {
  const box = sandbox();
  const env = {
    ...process.env,
    HOME: box.dir,
    AGENT_MANAGER_PIPELINE_DIR: box.dir,
    AGENT_MANAGER_DISPATCH_QUEUE: path.join(box.dir, 'dispatch-queue.json'),
    AGENT_MANAGER_DISPATCH_ENQUEUE: 'off',
    AGENT_MANAGER_CHAT_PLUGIN_URL: '',
  };
  const cli = path.join(__dirname, 'question.js');
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' }));
  const filed = run('file', JSON.stringify({ fromRole: 'developer', chatId: 'c1', title: 'CLI', body: 'does it work' }));
  assert.strictEqual(run('list')[0].id, filed.id);
  const up = run('up', JSON.stringify({ id: filed.id, by: 'dev-manager', reason: 'unsure', recommendation: 'yes' }));
  assert.strictEqual(up.question.holder, 'ceo');
  const answered = run('answer', JSON.stringify({ id: filed.id, by: 'ceo', answer: 'yes' }));
  assert.strictEqual(answered.question.state, 'answered');
  // It was asked by a chat and this pipeline has no chat plugin address: it stays listed, only as not delivered.
  const left = run('list');
  assert.strictEqual(left.length, 1);
  assert.strictEqual(left[0].undelivered, 'no chat plugin address is configured');
  const bad = spawnSync(process.execPath, [cli, 'answer', '{"id":"question-none-1","by":"owner","answer":"y"}'], { env, encoding: 'utf8' });
  assert.strictEqual(bad.status, 1);
  assert.match(bad.stderr, /not open to change/);
});

test('release also places a waiting question a lane left in done/, and leaves answered ones there', () => {
  const box = sandbox();
  const stuck = ask(box, { title: 'stuck' });
  const owners = ask(box, { title: 'owners' });
  const finished = ask(box, { title: 'finished' });
  questions.answerQuestion(finished.id, { by: 'owner', answer: 'y' }, box.opts);
  const done = path.join(box.dir, 'queue', 'done');
  const move = (record) => fs.writeFileSync(path.join(done, `${record.id}.json`), JSON.stringify(record));
  const passed = box.read('pending', stuck.id);
  questions.decide(passed, { action: 'up', reason: 'r' }, { by: 'dev-manager' });
  passed.terminalDisposition = 'recorded';
  move(passed);
  fs.rmSync(path.join(box.dir, 'queue', 'pending', `${stuck.id}.json`));
  const owned = box.read('pending', owners.id);
  questions.decide(owned, { action: 'up', reason: 'r' }, { by: 'dev-manager' });
  questions.decide(owned, { action: 'up', reason: 'r' }, { by: 'ceo' });
  move(owned);
  fs.rmSync(path.join(box.dir, 'queue', 'pending', `${owners.id}.json`));
  assert.deepStrictEqual(questions.release(box.opts).sort(), [owners.id, stuck.id].sort());
  assert.deepStrictEqual(box.where(stuck.id), ['pending']);
  assert.deepStrictEqual(box.where(owners.id), ['questions']);
  assert.deepStrictEqual(box.where(finished.id), ['done']);
  assert.strictEqual(box.read('pending', stuck.id).terminalDisposition, undefined);
  assert.deepStrictEqual(questions.release(box.opts), []);
});

test('stalledTask is kept on the record, returned by listOpen, and absent when not given', () => {
  const box = sandbox();
  const st = { id: 'T1', project: '/some/project', stage: 'blocked', reason: 'waiting', critical: true };
  const withIt = ask(box, { title: 'with stalled', stalledTask: st });
  const without = ask(box, { title: 'without stalled' });
  assert.deepStrictEqual(box.read('pending', withIt.id).question.stalledTask, st);
  assert.ok(!('stalledTask' in box.read('pending', without.id).question));
  const list = questions.listOpen(box.opts);
  assert.deepStrictEqual(list.find((q) => q.id === withIt.id).stalledTask, st);
  assert.ok(!('stalledTask' in list.find((q) => q.id === without.id)));
});

test('a filed stalled-task question keeps folder and lastHistoryAt; an old-shape call writes the same record as before', () => {
  const box = sandbox();
  const st = { id: 'T1', project: '/p', stage: 'blocked', reason: 'w', critical: true, folder: 'blocked', lastHistoryAt: '2026-12-24T23:03:00.000Z' };
  const r = ask(box, { title: 'snap', stalledTask: st });
  assert.deepStrictEqual(box.read('pending', r.id).question.stalledTask, st);
  const noHist = ask(box, { title: 'nohist', stalledTask: { ...st, lastHistoryAt: null } });
  assert.strictEqual(box.read('pending', noHist.id).question.stalledTask.lastHistoryAt, null);
  const old = ask(box, { title: 'old', stalledTask: { id: 'T1', project: '/p', stage: 'blocked', reason: 'w', critical: true } });
  assert.deepStrictEqual(Object.keys(box.read('pending', old.id).question.stalledTask), ['id', 'project', 'stage', 'reason', 'critical']);
});

const SNAP = { id: 'T1', project: '/p', stage: 'blocked', reason: 'w', critical: true, folder: 'blocked', lastHistoryAt: '2026-12-24T23:00:00.000Z' };
const at = (stage, time) => ({ stage, at: time });

test('stalledTaskMovedOn: merged, archived and a newer listed stage are moved on; the same stop is not', () => {
  const m = questions.stalledTaskMovedOn;
  assert.deepStrictEqual(m(SNAP, { state: 'done', data: { mergedAt: '2026-12-24T23:10:00.000Z', history: [] } }), { moved: true, folder: 'done' });
  assert.deepStrictEqual(m(SNAP, { state: 'done', data: { history: [at('merged', '2026-12-24T23:10:00.000Z')] } }), { moved: true, folder: 'done' });
  assert.deepStrictEqual(m(SNAP, { state: 'archived', data: { history: [] } }), { moved: true, folder: 'archived' });
  for (const stage of questions.MOVED_ON_STAGES) {
    assert.deepStrictEqual(m(SNAP, { state: 'pending', data: { history: [at('blocked', SNAP.lastHistoryAt), at(stage, '2026-12-24T23:01:00.000Z')] } }), { moved: true, folder: 'pending' }, stage);
  }
  // equal time is not newer
  assert.strictEqual(m(SNAP, { state: 'blocked', data: { history: [at('requeued', SNAP.lastHistoryAt)] } }).moved, false);
  // a newer entry with another stage does not count
  assert.strictEqual(m(SNAP, { state: 'blocked', data: { history: [at('blocked', SNAP.lastHistoryAt), at('stalled', '2026-12-24T23:30:00.000Z')] } }).moved, false);
  // an old merge before the asking does not count
  assert.strictEqual(m(SNAP, { state: 'blocked', data: { mergedAt: '2026-12-01T00:00:00.000Z', history: [] } }).moved, false);
  // an unreadable time is ignored
  assert.strictEqual(m(SNAP, { state: 'blocked', data: { history: [at('requeued', 'not a time')] } }).moved, false);
  // no history at the asking: any dated listed entry is newer
  assert.strictEqual(m({ ...SNAP, lastHistoryAt: null }, { state: 'pending', data: { history: [at('requeued', '2026-12-24T23:01:00.000Z')] } }).moved, true);
  // an old question, or a record that cannot be read
  assert.strictEqual(m({ id: 'T1', stage: 'blocked' }, { state: 'archived', data: {} }).moved, false);
  assert.strictEqual(m(SNAP, null).moved, false);
  assert.strictEqual(m(SNAP, { state: 'pending' }).moved, false);
});

test('closeMovedOn closes with the reason and a question-closed entry, goes to done/ and to nobody; a non-owner decide close still throws', () => {
  const box = sandbox();
  const r = ask(box, { title: 'moved', stalledTask: SNAP });
  const holder = r.question.holder;
  assert.throws(() => questions.decide(r, { action: 'close', reason: 'x' }, { by: 'dev-manager' }), /only the owner closes/);
  questions.closeMovedOn(r, { folder: 'pending' });
  assert.strictEqual(r.question.state, 'closed');
  assert.strictEqual(r.status, 'closed');
  assert.strictEqual(r.question.closed.reason, 'the task moved on: pending');
  assert.strictEqual(r.question.closed.by, 'claim-check');
  assert.strictEqual(r.question.holder, holder);
  assert.deepStrictEqual(r.question.passes, []);
  assert.strictEqual(r.question.answer, null);
  const last = r.history[r.history.length - 1];
  assert.strictEqual(last.stage, 'question-closed');
  assert.ok(last.detail.includes('the task moved on: pending'));
  const file = path.join(box.dir, 'queue', 'pending', `${r.id}.json`);
  fs.writeFileSync(file, JSON.stringify(r));
  questions.settle(file, box.opts);
  assert.deepStrictEqual(box.where(r.id), ['done']);
  assert.strictEqual(box.read('done', r.id).question.delivery, undefined);
  assert.throws(() => questions.closeMovedOn(r, { folder: 'pending' }), /not waiting/);
});

test('restall refuses a question a lane holds in drafting/, and changes nothing', () => {
  const box = sandbox();
  const r = ask(box, { stalledTask: { id: 'T1', stage: 'implement', reason: 'x' } });
  const lane = path.join(box.dir, 'queue', 'drafting', 'lane-1');
  fs.mkdirSync(lane, { recursive: true });
  fs.renameSync(path.join(box.dir, 'queue', 'pending', `${r.id}.json`), path.join(lane, `${r.id}.json`));
  const res = questions.restall(r.id, { stage: 'plan', reason: 'y' }, 'new body', box.opts);
  assert.strictEqual(res.ok, false);
  assert.ok(res.reason);
  const saved = JSON.parse(fs.readFileSync(path.join(lane, `${r.id}.json`), 'utf8'));
  assert.strictEqual(saved.question.stalledTask.stage, 'implement');
});

test('restall moves a questions/ item back to pending with its new stage, reason and body', () => {
  const box = sandbox({ worker: false });
  const r = ask(box, { stalledTask: { id: 'T2', stage: 'implement', reason: 'old reason' } });
  assert.deepStrictEqual(box.where(r.id), ['questions']);
  box.opts.workerRegistered = () => true;
  const res = questions.restall(r.id, { stage: 'plan', reason: 'new reason' }, 'The new stall text', box.opts);
  assert.deepStrictEqual(res, { ok: true });
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  const saved = box.read('pending', r.id);
  assert.strictEqual(saved.question.stalledTask.stage, 'plan');
  assert.strictEqual(saved.question.stalledTask.reason, 'new reason');
  assert.strictEqual(saved.question.holder, 'dev-manager');
  assert.strictEqual(saved.promptContext.rawText.split('\n')[0], 'The new stall text');
  assert.deepStrictEqual(box.queued, [r.id]);
});

test('restall keeps the old stall text as an Earlier stall: line in the body', () => {
  const box = sandbox();
  const r = ask(box, { stalledTask: { id: 'T3', stage: 'implement', reason: 'r' } });
  const res = questions.restall(r.id, { stage: 'plan', reason: 'r2' }, 'Fresh stall', box.opts);
  assert.deepStrictEqual(res, { ok: true });
  const body = box.read('pending', r.id).promptContext.rawText;
  assert.ok(body.split('\n').includes('Earlier stall: Which port should the page use?'), body);
});
