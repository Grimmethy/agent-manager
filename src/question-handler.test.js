'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// No test may reach a model: a call that is not the stand-in passed in fails, and so would one that got past it.
process.env.OLLAMA_URL = 'http://127.0.0.1:9';
const modelProvider = require('./model-provider.js');
modelProvider.providerFor = () => ({
  call: async () => { throw new Error('a real model call was attempted'); },
});

const questions = require('./question.js');
const { handleQuestion, parseReply, rolePageOf } = require('./question-handler.js');
const { getScriptHandler } = require('./script-handler-registry.js');
const { resolveSourceName, getRegisteredSource } = require('./task-source-registry.js');

const CEO_PAGE = '# CEO\n## Purpose\nCEOPURPOSE\n## Weights\nSECRETWEIGHT\n## How the owner decides\nfew questions\n';

function pages() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-pages-'));
  for (const [role, page] of [['dev-manager', '# Dev manager\nDEVPAGE\n'], ['ceo', CEO_PAGE]]) {
    fs.mkdirSync(path.join(dir, role));
    fs.writeFileSync(path.join(dir, role, 'SKILL.md'), page);
  }
  return { QUESTION_ROLE_SKILLS_DIR: dir };
}

// A claimed record, as a lane holds it: filed through the store into a scratch pipeline.
function claimed(extra = {}) {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-handler-'));
  assert.ok(pipelineDir.startsWith(os.tmpdir() + path.sep), 'the scratch pipeline must be a temp folder');
  return questions.fileQuestion({
    fromRole: 'developer',
    chatId: 'c1',
    title: 'Which port',
    body: 'Which port should the page use?',
    ...extra,
  }, {
    pipelineDir,
    workerRegistered: () => true,
    enqueue: () => {},
    dequeue: () => {},
  });
}

function run(task, reply, seen = [], env = pages()) {
  const provider = {
    call: async (opts) => {
      seen.push(opts);
      return { response: typeof reply === 'string' ? reply : JSON.stringify(reply) };
    },
  };
  return handleQuestion(task, { env, provider, label: 'local-model' });
}

const ANSWER = { kind: 'other', action: 'answer', answer: 'Use 7420.', basis: 'the page says so' };
const UP = { kind: 'other', action: 'up', reason: 'no rule', recommendation: 'Use 7420.' };

test('the source is registered with a script handler and generates nothing', () => {
  const task = claimed();
  assert.strictEqual(resolveSourceName(task), 'role_question');
  assert.strictEqual(getRegisteredSource('role_question').next(), null);
  assert.strictEqual(getScriptHandler('role_question'), handleQuestion);
});

test('loading the concern worker alone registers the question worker', () => {
  const { execFileSync } = require('child_process');
  const script = "require('./concern-handler.js'); console.log(typeof require('./script-handler-registry.js').getScriptHandler('role_question'))";
  const out = execFileSync(process.execPath, ['-e', script], { cwd: __dirname, encoding: 'utf8' });
  assert.strictEqual(out.trim(), 'function');
});

test('one model call whose prompt holds the question and the holder\'s role page', async () => {
  const seen = [];
  await run(claimed(), ANSWER, seen);
  assert.strictEqual(seen.length, 1);
  assert.match(seen[0].prompt, /You are the dev-manager/);
  assert.match(seen[0].prompt, /DEVPAGE/);
  assert.match(seen[0].prompt, /Which port should the page use\?/);
  assert.match(seen[0].prompt, /from a developer/);
  assert.match(seen[0].prompt, /no saved answers yet/);
  assert.match(seen[0].prompt, /money, outward-facing, permanent-delete, product-choice, loosening-a-check/);
});

test('a dev manager answer is not delivered: it goes to the CEO as a suggestion', async () => {
  const task = claimed();
  const res = await run(task, ANSWER);
  assert.strictEqual(res.outcome, 'suggested');
  assert.strictEqual(task.question.state, 'waiting');
  assert.strictEqual(task.question.answer, null);
  assert.strictEqual(task.question.holder, 'ceo');
  const [pass] = task.question.passes;
  assert.strictEqual(pass.by, 'dev-manager (local-model)');
  assert.strictEqual(pass.recommendation, 'Use 7420.');
  assert.match(pass.reason, /suggested answer for checking \(basis: the page says so\)/);
});

test('the CEO sees the suggestion, and its answer is delivered with its basis in the history', async () => {
  const task = claimed();
  await run(task, ANSWER);
  const seen = [];
  const corrected = { ...ANSWER, answer: 'Use 7466.', basis: 'the other page' };
  const res = await run(task, corrected, seen);
  assert.match(seen[0].prompt, /You are the ceo/);
  assert.match(seen[0].prompt, /Suggested answer: Use 7420\./);
  assert.match(seen[0].prompt, /CEOPURPOSE/);
  assert.match(seen[0].prompt, /few questions/);
  assert.doesNotMatch(seen[0].prompt, /SECRETWEIGHT/);
  assert.strictEqual(res.outcome, 'answered');
  assert.strictEqual(task.question.state, 'answered');
  assert.strictEqual(task.question.answer.text, 'Use 7466.');
  assert.strictEqual(task.question.answer.by, 'ceo (local-model)');
  assert.ok(task.history.some((h) => h.stage === 'question-basis' && h.detail === 'the other page'));
});

test('a reply of up moves one step, with the recommendation', async () => {
  const task = claimed();
  const res = await run(task, UP);
  assert.strictEqual(res.outcome, 'passed-up');
  assert.strictEqual(task.question.holder, 'ceo');
  assert.strictEqual(task.question.passes[0].reason, 'no rule');
  assert.strictEqual(task.question.passes[0].recommendation, 'Use 7420.');
  await run(task, UP);
  assert.strictEqual(task.question.holder, 'owner');
});

test('an owner-only kind goes to the owner from any manager, whatever the reply says to do', async () => {
  for (const reply of [ANSWER, UP]) {
    for (const fromRole of ['developer', 'dev-manager']) {
      const task = claimed({ fromRole });
      const res = await run(task, { ...reply, kind: 'money' });
      assert.strictEqual(res.outcome, 'passed-up');
      assert.strictEqual(task.question.holder, 'owner');
      assert.strictEqual(task.question.state, 'waiting');
      assert.strictEqual(task.question.answer, null);
      const last = task.question.passes[task.question.passes.length - 1];
      assert.strictEqual(last.to, 'owner');
      assert.strictEqual(last.recommendation, 'Use 7420.');
      assert.match(last.reason, /only the owner decides this kind: money/);
    }
  }
});

test('a reply that is not valid throws and leaves the question as it was', async () => {
  const bad = [
    'no json here',
    '{"kind":"other"',
    { action: 'answer', answer: 'a', basis: 'b' },
    { ...ANSWER, kind: 'spending' },
    { ...ANSWER, action: 'drop' },
    { ...ANSWER, answer: ' ' },
    { ...ANSWER, basis: '' },
    { ...UP, reason: '' },
    { ...UP, recommendation: '' },
  ];
  for (const reply of bad) {
    const task = claimed();
    const before = JSON.stringify(task);
    await assert.rejects(run(task, reply), undefined, JSON.stringify(reply));
    assert.strictEqual(JSON.stringify(task), before, JSON.stringify(reply));
  }
});

test('parseReply takes the object out of surrounding words', () => {
  assert.strictEqual(parseReply(`sure ${JSON.stringify(ANSWER)} done`).answer, 'Use 7420.');
});

test('a missing role page stops the run before any model call', async () => {
  const seen = [];
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'question-nopage-'));
  await assert.rejects(run(claimed(), ANSWER, seen, { QUESTION_ROLE_SKILLS_DIR: empty }), /ENOENT/);
  assert.strictEqual(seen.length, 0);
});

test('a question that needs nothing from a lane is left alone, with no model call', async () => {
  const seen = [];
  const owners = claimed({ fromRole: 'ceo' });
  const res = await run(owners, ANSWER, seen);
  assert.strictEqual(res.outcome, 'nothing-to-do');
  assert.strictEqual(owners.question.answer, null);
  const answered = claimed();
  questions.decide(answered, { action: 'answer', answer: 'x' }, { by: 'owner' });
  assert.strictEqual((await run(answered, ANSWER, seen)).outcome, 'nothing-to-do');
  assert.strictEqual(seen.length, 0);
});

test('the role page path comes from the setting, else the installed skill', () => {
  assert.strictEqual(rolePageOf('dev-manager', { HOME: '/h' }), path.join('/h', '.claude', 'skills', 'dev-manager', 'SKILL.md'));
  assert.strictEqual(rolePageOf('ceo', { HOME: '/h', QUESTION_ROLE_SKILLS_DIR: '/s' }), path.join('/s', 'ceo', 'SKILL.md'));
});
