'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Nor the live queue: a held question reports its cause as a concern, and a read that worked offers held questions again.
const questionFault = require('./question-fault.js');
questionFault.reportFault = () => 'concern-test';
questionFault.callsWorkAgain = () => [];
const questions = require('./question.js');
const { handleQuestion } = require('./question-handler.js');

const STEP_CAUSE = JSON.stringify({ kind: 'other', basis: 'the page says so' });
const STEP_ACTION = JSON.stringify({ action: 'answer', reason: 'it can be settled here' });
const STEP_TEXT = JSON.stringify({ answer: 'Use 7420.', evidence: 'The stalled task text' });
const BAD_REPLY = 'not json at all';

function scratch(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  assert.ok(dir.startsWith(os.tmpdir() + path.sep), 'the scratch folder must be a temp folder');
  return dir;
}

function pages() {
  const dir = scratch('small-steps-pages-');
  for (const role of ['dev-manager', 'ceo', 'principles', 'developer']) {
    fs.mkdirSync(path.join(dir, role));
    fs.writeFileSync(path.join(dir, role, 'SKILL.md'), `# ${role}\nPAGE\n`);
  }
  return { QUESTION_ROLE_SKILLS_DIR: dir };
}

// A dev-manager question stalled on a critical task. replies feed the lane provider in order (an Error throws).
function setup(replies, history = []) {
  const pipelineDir = scratch('small-steps-');
  const task = questions.fileQuestion({ fromRole: 'developer', chatId: 'c1', title: 'Which port', body: 'Which port should the page use?' }, {
    pipelineDir,
    workerRegistered: () => true,
    enqueue: () => {},
    dequeue: () => {},
  });
  task.question.stalledTask = { id: 'T-STALL', critical: true, project: pipelineDir, stage: 'implement', reason: 'blocked' };
  const seen = [];
  let i = 0;
  const provider = {
    call: async (opts) => {
      seen.push(opts);
      const r = replies[Math.min(i++, replies.length - 1)];
      if (r instanceof Error) throw r;
      return { response: r };
    },
  };
  const taken = [];
  const claudeSeen = [];
  const claude = {
    callOnce: async (opts) => {
      claudeSeen.push(opts);
      return { response: JSON.stringify({ kind: 'other', action: 'up', reason: 'no rule', recommendation: 'Fix it.', evidence: 'src/q.js:1' }) };
    },
  };
  const find = async () => ({ state: 'queue', data: { history, premiumPriority: false, promptContext: { rawText: 'The stalled task text' } } });
  const ctx = {
    env: pages(),
    provider,
    label: 'local-model',
    claude,
    find,
    projects: [{ pipelineDir, repoRoot: pipelineDir }],
    ruleFacts: () => ({}),
    takeAction: async (opts) => { taken.push(opts); return { ok: true, action: opts.action }; },
    actionRoutes: () => ({}),
  };
  return { task, ctx, seen, claudeSeen, taken };
}

test('a stall no rule settles is settled by the lane provider through the small steps, with no claude call', async () => {
  const { task, ctx, seen, claudeSeen, taken } = setup([STEP_CAUSE, STEP_ACTION, STEP_TEXT]);
  assert.strictEqual(task.question.holder, 'dev-manager');
  const out = await handleQuestion(task, ctx);
  assert.strictEqual(seen.length, 3, 'the three steps run on the lane provider');
  assert.strictEqual(claudeSeen.length, 0, 'no claude call for a stall the steps settle');
  assert.strictEqual(out.outcome, 'acted', 'the action is carried out, not passed to the CEO as a suggestion');
  assert.deepStrictEqual(taken.map((t) => [t.task.id, t.action, t.reason, t.by]), [['T-STALL', 'answer', 'it can be settled here', 'dev-manager (steps: local-model)']]);
  assert.strictEqual(JSON.parse(task.question.answer.text || task.question.answer.answer).text, 'Use 7420.');
  assert.match(seen[0].prompt, /The stalled task text/, 'the steps see the stalled task itself');
});

test('escalate makes the present read on the bigger model, with the step findings in the prompt', async () => {
  const { task, ctx, claudeSeen } = setup([STEP_CAUSE, STEP_ACTION, BAD_REPLY]);
  await handleQuestion(task, ctx);
  assert.strictEqual(claudeSeen.length, 1, 'the present read runs once');
  assert.match(claudeSeen[0].prompt, /=== WHAT THE SMALL STEPS FOUND ===/);
  assert.match(claudeSeen[0].prompt, /"basis": "the page says so"/);
});

test('a lane provider that does not answer runs the present read with the same question and no findings', async () => {
  const { task, ctx, claudeSeen } = setup([new Error('lane provider down')]);
  await handleQuestion(task, ctx);
  assert.strictEqual(claudeSeen.length, 1, 'the present read runs');
  assert.doesNotMatch(claudeSeen[0].prompt, /=== WHAT THE SMALL STEPS FOUND ===/);
  assert.match(claudeSeen[0].prompt, /Which port should the page use\?/);
});

test('a second stall after a small-step action goes to the default model, not the backup', async () => {
  const history = [{ stage: 'manager-action', detail: 'dev-manager (steps: local-model) answer: Use 7420.' }];
  const { task, ctx, claudeSeen } = setup([new Error('lane provider down')], history);
  await handleQuestion(task, ctx);
  assert.strictEqual(claudeSeen.length, 1);
  assert.strictEqual(claudeSeen[0].model, process.env.STALLED_CRITICAL_MODEL || 'sonnet');
  assert.notStrictEqual(claudeSeen[0].model, process.env.STALLED_CRITICAL_BACKUP_MODEL || 'opus');
});

// FF-13: the CEO takes a stalled case through the same rules and small steps.
const STEP_NONE = JSON.stringify({ action: 'none', reason: 'the page is already set' });

function ceoSetup(replies, kind) {
  const s = setup(replies);
  s.task.question.holder = 'ceo';
  if (kind) s.task.question.kind = kind;
  return s;
}

test('FF-13: a stall the CEO holds is settled by the steps with no claude call', async () => {
  const { task, ctx, seen, claudeSeen } = ceoSetup([STEP_CAUSE, STEP_ACTION, STEP_TEXT]);
  await handleQuestion(task, ctx);
  assert.strictEqual(seen.length, 3, 'the three steps run on the lane provider');
  assert.strictEqual(claudeSeen.length, 0, 'no claude call for a stall the steps settle');
  assert.strictEqual(task.question.usageLog.length, 3, 'a usage entry per step');
  assert.ok(task.question.usageLog.every((u) => u.by === 'ceo' && u.model === 'local-model'), 'each step names the ceo and the lane model');
  assert.strictEqual(task.question.answer.by, 'ceo (steps: local-model)');
});

test('FF-13: an owner-only kind held by the CEO goes to the owner before any small step runs', async () => {
  const { task, ctx, seen, claudeSeen } = ceoSetup([STEP_CAUSE, STEP_ACTION, STEP_TEXT], 'money');
  await handleQuestion(task, ctx);
  assert.strictEqual(seen.length, 0, 'no small step runs');
  assert.strictEqual(claudeSeen.length, 0, 'no claude call');
  assert.notStrictEqual(task.question.holder, 'ceo', 'the owner holds it now');
});

test('FF-13: the CEO action none closes the question with its reason and changes nothing on the task', async () => {
  const { task, ctx, seen, claudeSeen } = ceoSetup([STEP_CAUSE, STEP_NONE]);
  const out = await handleQuestion(task, ctx);
  assert.strictEqual(seen.length, 2, 'the cause and action steps run; the text step does not');
  assert.strictEqual(claudeSeen.length, 0, 'no claude call');
  assert.strictEqual(task.question.state, 'answered');
  assert.match(JSON.stringify(task.question), /the page is already set/);
  assert.strictEqual(out.outcome, 'answered');
});

test('FF-13: a failed small step runs the CEO present read for the same question', async () => {
  const { task, ctx, claudeSeen } = ceoSetup([STEP_CAUSE, STEP_ACTION, BAD_REPLY]);
  await handleQuestion(task, ctx);
  assert.strictEqual(claudeSeen.length, 1, 'the present read runs once');
  assert.match(claudeSeen[0].prompt, /=== WHAT THE SMALL STEPS FOUND ===/);
  assert.match(claudeSeen[0].prompt, /Which port should the page use\?/);
});

// FF-11: a step the small model missed is kept as a case once the bigger model settled it.
async function missesOf(replies, claude) {
  const { task, ctx } = setup(replies);
  const kept = [];
  const out = await handleQuestion(task, { ...ctx, ...(claude ? { claude } : {}), recordMiss: async (m) => { kept.push(m); } });
  return { kept, out };
}

test('FF-11: an escalated step is recorded with its raw reply and what the bigger model chose', async () => {
  const { kept } = await missesOf([STEP_CAUSE, STEP_ACTION, BAD_REPLY]);
  assert.deepStrictEqual(kept, [{ taskId: 'T-STALL', step: 'text', model: 'local-model', reply: BAD_REPLY, reason: 'the reply held no JSON object', chosen: { action: 'up', text: 'Fix it.' }, by: 'dev-manager' }]);
});

test('FF-11: nothing is recorded when the steps settle it, when the bigger read fails, or when its reply cannot be used', async () => {
  assert.strictEqual((await missesOf([STEP_CAUSE, STEP_ACTION, STEP_TEXT])).kept.length, 0);
  assert.strictEqual((await missesOf([BAD_REPLY], { callOnce: async () => { throw new Error('down'); } })).kept.length, 0);
  assert.strictEqual((await missesOf([BAD_REPLY], { callOnce: async () => ({ response: 'words' }) })).kept.length, 0);
});

test('FF-11: a case that cannot be kept changes nothing for the question', async () => {
  const { task, ctx } = setup([BAD_REPLY]);
  const file = path.join(scratch('small-steps-file-'), 'not-a-folder');
  fs.writeFileSync(file, '');
  const out = await handleQuestion(task, { ...ctx, pipelineDir: file });
  assert.strictEqual(out.outcome, 'passed-up');
});

test('an owner-only kind from the small steps is never acted on: it goes up', async () => {
  const { task, ctx, taken } = setup([JSON.stringify({ kind: 'loosening-a-check', basis: 'b' }), STEP_ACTION, STEP_TEXT]);
  const out = await handleQuestion(task, ctx);
  assert.strictEqual(out.outcome, 'passed-up');
  assert.strictEqual(taken.length, 0);
});

test('a small step that asks for the bigger read, or repeats an action already tried, goes to the bigger model with nothing done', async () => {
  const bigger = setup([STEP_CAUSE, JSON.stringify({ action: 'bigger', reason: 'the task text must be rewritten' })]);
  await handleQuestion(bigger.task, bigger.ctx);
  assert.strictEqual(bigger.claudeSeen.length, 1);
  assert.strictEqual(bigger.taken.length, 0);
  const again = setup([STEP_CAUSE, STEP_ACTION, STEP_TEXT], [{ stage: 'manager-action', detail: 'dev-manager (steps: local-model): answer: it can be settled here' }]);
  await handleQuestion(again.task, again.ctx);
  assert.strictEqual(again.claudeSeen.length, 1, 'answer was tried once, so it is not on offer');
  assert.strictEqual(again.taken.length, 0);
});

test('a leave and a correction chosen by the small steps are carried out through the same gate', async () => {
  const cases = [['leave', 'It would stall again if no lane takes it.'], ['correction', 'Use the port the task text names.']];
  for (const [action, answer] of cases) {
    const { task, ctx, claudeSeen, taken } = setup([STEP_CAUSE, JSON.stringify({ action, reason: 'because' }), JSON.stringify({ answer, evidence: 'The stalled task text' })]);
    const out = await handleQuestion(task, ctx);
    assert.strictEqual(out.outcome, 'acted', action);
    assert.deepStrictEqual(taken.map((t) => [t.task.id, t.action, t.reason]), [['T-STALL', action, 'because']]);
    assert.strictEqual(claudeSeen.length, 0);
  }
});
