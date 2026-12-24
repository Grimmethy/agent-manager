'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-calls-'));
process.env.AGENT_MANAGER_REPO_ROOT = root;
process.env.AGENT_MANAGER_PIPELINE_DIR = root;
process.env.AGENT_MANAGER_ADHOC_PLAN_GROUNDING = 'false';
process.env.AGENT_MANAGER_PRINCIPLES = 'false';
delete process.env.AGENT_MANAGER_TRAJECTORY;

const { recordPlanCall, computePromptVersion, PROMPT_VERSION } = require('./plan-call-record.js');
const { RESPONSE_TEXT_CAP } = require('./draft-attempt-record.js');
const { listTrajectories, readTrajectory } = require('./trajectory.js');
const { loadCases, isFinished, reask, summarize, parseArgs, main } = require('./plan-reask.js');
const { runPlanPass } = require('./local-draft.js');

const PLAN = [
  'PLAN:',
  '1. Change src/a.js so that it reads the value.',
  '2. Add a test in src/a.test.js for the value that is read.',
  '3. Keep every other behaviour of the reader as it is today, so that no caller has to change with this step.',
  '',
  'CRITERIA:',
  '- src/a.js reads the value',
].join('\n');

function info(extra) {
  return {
    pipelineDir: root,
    taskId: 'adhoc-unit',
    kind: 'first',
    prompt: 'the whole prompt',
    result: { response: PLAN },
    model: 'model-a',
    local: true,
    temperature: 0.4,
    numPredict: 900,
    think: false,
    ...extra,
  };
}

test('a plan call keeps its reply, model and prompt version on the attempt and the whole prompt on disk', () => {
  const attempt = { attemptNo: 2 };
  const prompt = `start ${'x'.repeat(30000)} end`;
  const entry = recordPlanCall(attempt, info({ taskId: 'adhoc-big', prompt }));
  assert.equal(attempt.planCalls.length, 1);
  assert.equal(entry.reply, PLAN);
  assert.equal(entry.model, 'model-a');
  assert.equal(entry.promptVersion, PROMPT_VERSION);
  assert.match(entry.promptVersion, /^[0-9a-f]{12}$/);
  assert.equal(entry.stored, true);
  assert.equal(entry.promptStored, true);
  const files = listTrajectories(root, 'adhoc-big');
  assert.equal(files.length, 1);
  assert.equal(readTrajectory(files[0].file).messages[0].content, prompt);
});

test('two calls of one attempt keep two files', () => {
  const attempt = { attemptNo: 1 };
  recordPlanCall(attempt, info({ taskId: 'adhoc-two' }));
  recordPlanCall(attempt, info({ taskId: 'adhoc-two', kind: 'thin-re-roll' }));
  assert.equal(listTrajectories(root, 'adhoc-two').length, 2);
});

test('the reply on the record is cut at the response cap', () => {
  const entry = recordPlanCall({ attemptNo: 1 }, info({ result: { response: 'y'.repeat(RESPONSE_TEXT_CAP + 500) } }));
  assert.equal(entry.replyChars, RESPONSE_TEXT_CAP + 500);
  assert.ok(entry.reply.startsWith('y'.repeat(RESPONSE_TEXT_CAP)));
  assert.ok(entry.reply.length < RESPONSE_TEXT_CAP + 100);
});

test('a reply that cannot be stored is said so on the entry', () => {
  const none = recordPlanCall({ attemptNo: 1 }, info({ result: {} }));
  assert.equal(none.stored, false);
  assert.match(none.why, /no reply text/);
  const noFile = recordPlanCall({ attemptNo: 1 }, info(), { write: () => null });
  assert.equal(noFile.promptStored, false);
  assert.match(noFile.promptWhy, /not written/);
  const thrown = recordPlanCall({ attemptNo: 1 }, info(), { write: () => { throw new Error('disk full'); } });
  assert.equal(thrown.promptStored, false);
  assert.match(thrown.why, /disk full/);
});

test('the prompt version follows the content of the prompt files', () => {
  const file = path.join(root, 'words.txt');
  fs.writeFileSync(file, 'one');
  const first = computePromptVersion([file]);
  fs.writeFileSync(file, 'two');
  assert.notEqual(computePromptVersion([file]), first);
});

async function planPass(id, replies) {
  const task = {
    id,
    domain: 'adhoc',
    source: 'adhoc',
    title: 'Read the value',
    promptContext: { rawText: 'Make the reader read the value.' },
    history: [],
  };
  const attempt = { attemptNo: 1, tiers: [] };
  const sent = [];
  let n = 0;
  const outcome = await runPlanPass(task, {
    maybeLocked: (local, fn) => fn(),
    resolvedCallIsLocal: true,
    resolvedLocalCall: async (opts) => {
      sent.push(opts.prompt);
      n += 1;
      return { response: replies[n - 1] };
    },
    profileSupportsThink: false,
    attempt,
  });
  return { task, attempt, sent, outcome };
}

test('the plan pass stores every call, the thin re-roll included', async () => {
  const { attempt, sent } = await planPass('adhoc-pass', ['Let me read the files first.', PLAN]);
  assert.equal(sent.length, 2);
  assert.deepEqual(attempt.planCalls.map((c) => c.kind), ['first', 'thin-re-roll']);
  assert.equal(attempt.planCalls[0].reply, 'Let me read the files first.');
  assert.equal(attempt.planCalls[1].reply, PLAN);
  const stored = listTrajectories(root, 'adhoc-pass').map((r) => readTrajectory(r.file).messages[0].content);
  assert.deepEqual(stored.sort(), [...sent].sort());
});

test('a plan that cannot be written to disk still goes on, and the task history says it', async () => {
  const blocker = path.join(root, 'instances', 'trajectories', 'adhoc-blocked');
  fs.mkdirSync(path.dirname(blocker), { recursive: true });
  fs.writeFileSync(blocker, 'a file where the folder should be');
  const { task, attempt, outcome } = await planPass('adhoc-blocked', [PLAN]);
  assert.equal(outcome.blocked, false);
  assert.equal(attempt.planCalls[0].promptStored, false);
  assert.ok(task.history.some((h) => h.stage === 'advisory' && /plan call 1 not stored/.test(h.detail)));
});

test('stored cases are the first calls, and re-asking compares the changed prompt', async () => {
  const attempt = { attemptNo: 1 };
  recordPlanCall(attempt, info({ taskId: 'case-1', prompt: 'OLD words', result: { response: 'Let me look.' } }));
  recordPlanCall(attempt, info({ taskId: 'case-1', prompt: 'a send-back', kind: 'principles-send-back', startedMs: Date.now() + 5000 }));
  recordPlanCall({ attemptNo: 1 }, info({ taskId: 'case-2', local: false }));
  const cases = loadCases(root, ['case-1', 'case-2']);
  assert.deepEqual(cases.map((c) => c.prompt), ['OLD words', 'the whole prompt']);
  const asked = [];
  const rows = await reask(cases, {
    change: (prompt) => prompt.replace('OLD', 'NEW'),
    call: async (opts) => {
      asked.push(opts);
      return { response: PLAN };
    },
  });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].prompt, 'NEW words');
  assert.equal(asked[0].model, 'model-a');
  assert.equal(asked[0].gpuClass, 'audit');
  assert.equal(asked[0].numPredict, 900);
  assert.equal(asked[0].allowSideFindings, false);
  assert.match(rows[1].skipped, /cloud model/);
  assert.deepEqual(summarize(rows), { cases: 2, asked: 1, skipped: 1, failed: 0, finishedBefore: 0, finishedAfter: 1 });
});

test('a finished plan needs numbered steps and a criteria block', () => {
  assert.equal(isFinished(PLAN), true);
  assert.equal(isFinished('1. a\n2. b'), false);
  assert.equal(isFinished('CRITERIA:\n- a'), false);
});

test('the tool needs named cases, and listing asks no model', async () => {
  assert.throws(() => parseArgs([root]), /say which cases/);
  assert.throws(() => parseArgs([root, '--task']), /needs a value/);
  const out = [];
  await main([root, '--list', '--task', 'case-1'], {
    call: async () => { throw new Error('no model here'); },
    write: (s) => out.push(s),
  });
  assert.match(out.join(''), /case-1 {2}model-a/);
  assert.match(out.join(''), /1 stored case/);
});

test('a failed plan call is kept with its error, and the error still reaches the caller', async () => {
  const attempt = { attemptNo: 1, tiers: [] };
  const task = { id: 'adhoc-threw', domain: 'adhoc', source: 'adhoc', title: 'Read the value', promptContext: { rawText: 'Make the reader read the value.' }, history: [] };
  await assert.rejects(runPlanPass(task, {
    maybeLocked: (local, fn) => fn(),
    resolvedCallIsLocal: true,
    resolvedLocalCall: async () => {
      throw new Error('model timed out');
    },
    profileSupportsThink: false,
    attempt,
  }), /model timed out/);
  assert.equal(attempt.planCalls[0].stored, false);
  assert.equal(attempt.planCalls[0].error, 'model timed out');
  assert.equal(attempt.planCalls[0].promptStored, true);
});

test('the principles send-back and its reply are kept', async () => {
  const skill = path.join(root, 'principles.md');
  fs.writeFileSync(skill, '## P-1 Events\n\nPlan question: Is there an event?\n');
  process.env.AGENT_MANAGER_PRINCIPLES_PATH = skill;
  delete process.env.AGENT_MANAGER_PRINCIPLES;
  try {
    const section = '## Principles\nP-1: no event is needed here';
    const { attempt } = await planPass('adhoc-sent-back', [PLAN, section]);
    assert.deepEqual(attempt.planCalls.map((c) => c.kind), ['first', 'principles-send-back']);
    assert.equal(attempt.planCalls[1].reply, section);
  } finally {
    process.env.AGENT_MANAGER_PRINCIPLES = 'false';
    delete process.env.AGENT_MANAGER_PRINCIPLES_PATH;
  }
});
