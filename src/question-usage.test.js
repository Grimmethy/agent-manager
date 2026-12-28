'use strict';
require('./test-tmp-cleanup');

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// No test may reach a model: the provider stand-in fails if a real call is attempted.
process.env.OLLAMA_URL = 'http://127.0.0.1:9';
const modelProvider = require('./model-provider.js');
modelProvider.providerFor = () => ({
  call: async () => { throw new Error('a real model call was attempted'); },
});

// Nor the live queue: a held question reports its cause as a concern, and a read that worked offers held questions again.
const questionFault = require('./question-fault.js');
questionFault.reportFault = () => 'concern-test';
questionFault.callsWorkAgain = () => [];
const questions = require('./question.js');
const { handleQuestion } = require('./question-handler.js');

const PAGE = '# Dev manager\nDEVPAGE\n';
const CEO_PAGE = '# CEO\n## Purpose\nCEOPURPOSE\n';
const PRINCIPLES_PAGE = '# Principles\n## The principles\n**P-4 Failures have a response.** PRINCIPLE-FOUR\n';
const DEVELOPER_PAGE = '# Developer\n## Purpose\nDEVELOPERPURPOSE\n';

function pages() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-usage-pages-'));
  for (const [role, page] of [['dev-manager', PAGE], ['ceo', CEO_PAGE], ['principles', PRINCIPLES_PAGE], ['developer', DEVELOPER_PAGE]]) {
    fs.mkdirSync(path.join(dir, role));
    fs.writeFileSync(path.join(dir, role, 'SKILL.md'), page);
  }
  return { QUESTION_ROLE_SKILLS_DIR: dir };
}

function claimed() {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-usage-'));
  return questions.fileQuestion({
    fromRole: 'developer',
    chatId: 'c1',
    title: 'Which port',
    body: 'Which port should the page use?',
  }, {
    pipelineDir,
    workerRegistered: () => true,
    enqueue: () => {},
    dequeue: () => {},
  });
}

const STALL = { id: 'HUB0042', project: '/home/x/ops-pipeline', stage: 'pending', reason: 'refused', critical: true };
const OPS = [{ label: 'ops', repoRoot: '/home/x/ops-repo', pipelineDir: '/home/x/ops-pipeline' }];
const GOOD = { kind: 'other', action: 'up', reason: 'the stall is a bad path', recommendation: 'Fix the path.', evidence: 'src/q.js:12' };

function stalledClaim() {
  const task = claimed();
  task.question.stalledTask = { ...STALL };
  return task;
}

function claudeReturning(result, calls = []) {
  return {
    callOnce: async (opts) => {
      calls.push(opts);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

async function readWith(task, claude) {
  const provider = { call: async () => { throw new Error('provider.call used for a stalled critical question'); } };
  return handleQuestion(task, { find: async () => ({ data: { history: [] }, state: 'pending', path: '' }), env: pages(), provider, claude, projects: OPS });
}

// The lane's provider refuses in these three, so the failed first small step is on the log too; they are about the big read.
const bigReads = (task) => task.question.usageLog.filter((e) => e.step === 'bigger read');

// FF-46: usage is saved on the question record, one entry per read.
test('a stalled read saves the model and the CLI usage on the record', async () => {
  delete process.env.STALLED_CRITICAL_MODEL;
  const task = stalledClaim();
  const usage = { input_tokens: 120, output_tokens: 45 };
  await readWith(task, claudeReturning({ response: JSON.stringify(GOOD), usage }));
  const log = bigReads(task);
  assert.strictEqual(log.length, 1);
  assert.strictEqual(log[0].model, 'sonnet');
  assert.deepStrictEqual(log[0].usage, usage);
  assert.ok(typeof log[0].at === 'string' && log[0].at.length > 0);
});

test('a read where the CLI gives no usage saves the entry without a usage field, never 0', async () => {
  delete process.env.STALLED_CRITICAL_MODEL;
  const task = stalledClaim();
  await readWith(task, claudeReturning({ response: JSON.stringify(GOOD) }));
  const log = bigReads(task);
  assert.strictEqual(log.length, 1);
  assert.ok(!('usage' in log[0]), 'usage must be absent when the CLI gave none');
});

test('a read that fails in the claude call still saves an entry, with no usage', async () => {
  delete process.env.STALLED_CRITICAL_MODEL;
  const task = stalledClaim();
  const res = await readWith(task, claudeReturning(new Error('boom')));
  assert.strictEqual(res.outcome, 'held');
  const log = bigReads(task);
  assert.strictEqual(log.length, 1);
  assert.strictEqual(log[0].model, 'sonnet');
  assert.ok(!('usage' in log[0]));
});

// FF-10: every step of a stalled case is on the log with its step, model and result.
const CAUSE = JSON.stringify({ kind: 'other', basis: 'the page says so' });
const ACTION = JSON.stringify({ action: 'answer', reason: 'it can be settled here' });
const TEXT = JSON.stringify({ answer: 'Use 7420.', evidence: 'the task reads: use the port' });

// replies feed the lane's provider in order; an Error throws.
async function runCase(replies, claude, extra = {}) {
  const task = stalledClaim();
  const data = { history: [], promptContext: { rawText: 'The task reads: use the port 7420.' } };
  let i = 0;
  const provider = { call: async () => { const r = replies[i++]; if (r instanceof Error) throw r; return r; } };
  await handleQuestion(task, { find: async () => ({ data, state: 'pending', path: '' }), env: pages(), provider, label: 'lane-model', claude, projects: OPS, ruleFacts: () => ({}), takeAction: async (o) => ({ ok: true, action: o.action }), actionRoutes: () => ({}), ...extra });
  return { task, calls: i, rows: task.question.usageLog.map((e) => [e.step, e.model, e.passed, 'usage' in e]) };
}

test('three small steps that pass: one entry each, in order, with the usage the provider gave', async () => {
  const usage = { input_tokens: 7, output_tokens: 3 };
  const claudeCalls = [];
  const { task, rows } = await runCase([{ response: CAUSE, usage }, { response: ACTION }, { response: TEXT, usage: 'n/a' }], claudeReturning({}, claudeCalls));
  assert.deepStrictEqual(rows, [['cause', 'lane-model', true, true], ['action', 'lane-model', true, false], ['text', 'lane-model', true, false]]);
  assert.deepStrictEqual(task.question.usageLog[0].usage, usage);
  assert.strictEqual(claudeCalls.length, 0);
});

test('an escalate at action, then the bigger read: the failed step says so and no entry is made for text', async () => {
  const { rows } = await runCase([{ response: CAUSE }, { response: 'not json' }], claudeReturning({ response: JSON.stringify(GOOD), usage: { input_tokens: 1 } }));
  assert.deepStrictEqual(rows, [['cause', 'lane-model', true, false], ['action', 'lane-model', false, false], ['bigger read', 'sonnet', true, true]]);
});

test('a kind that is not on the list is refused at the cause step, before another call is made', async () => {
  const { rows } = await runCase([{ response: JSON.stringify({ kind: 'no-such-kind', basis: 'b' }) }, { response: ACTION }, { response: TEXT }], claudeReturning(new Error('boom')));
  assert.deepStrictEqual(rows.map((r) => [r[0], r[2]]), [['cause', false], ['bigger read', false]]);
});

test('a prompt over the limit makes no call and still gets its failed entry', async () => {
  const task = stalledClaim();
  task.question.stalledTask.reason = 'x'.repeat(4 * require('./stall-steps.js').PROMPT_LIMIT_TOKENS);
  let calls = 0;
  await handleQuestion(task, { find: async () => ({ data: { history: [] }, state: 'pending', path: '' }), env: pages(), provider: { call: async () => { calls += 1; } }, label: 'lane-model', claude: claudeReturning(new Error('boom')), projects: OPS, ruleFacts: () => ({}) });
  assert.strictEqual(calls, 0);
  assert.deepStrictEqual(task.question.usageLog.map((e) => [e.step, e.passed, 'usage' in e]), [['cause', false, false], ['bigger read', false, false]]);
});

test('a bigger read that threw, and one whose reply cannot be read, are both marked failed; the second keeps its usage', async () => {
  const threw = await runCase([new Error('lane down')], claudeReturning(new Error('boom')));
  assert.deepStrictEqual(threw.rows.at(-1), ['bigger read', 'sonnet', false, false]);
  const unread = await runCase([new Error('lane down')], claudeReturning({ response: 'no json', usage: { input_tokens: 4 } }));
  assert.deepStrictEqual(unread.rows.at(-1), ['bigger read', 'sonnet', false, true]);
});

test('a case a rule settled: one entry, step rule on no model, and nothing else is called', async () => {
  const task = stalledClaim();
  task.question.stalledTask.stage = 'unclaimed';
  task.createdAt = '2026-01-01T00:00:00.000Z';
  const never = async () => { throw new Error('a model was called for a case a rule settles'); };
  const res = await handleQuestion(task, { find: async () => ({ data: { history: [], premiumPriority: false }, state: 'pending', path: '' }), env: pages(), provider: { call: never }, claude: { callOnce: never }, projects: OPS, actionRoutes: () => ({}), takeAction: async () => ({ ok: true }) });
  assert.strictEqual(res.outcome, 'acted');
  assert.deepStrictEqual(task.question.usageLog.map((e) => [e.step, e.model, e.passed, 'usage' in e]), [['rule', 'none', true, false]]);
});
