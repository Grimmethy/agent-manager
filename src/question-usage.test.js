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

// FF-46: usage is saved on the question record, one entry per read.
test('a stalled read saves the model and the CLI usage on the record', async () => {
  delete process.env.STALLED_CRITICAL_MODEL;
  const task = stalledClaim();
  const usage = { input_tokens: 120, output_tokens: 45 };
  await readWith(task, claudeReturning({ response: JSON.stringify(GOOD), usage }));
  const log = task.question.usageLog;
  assert.strictEqual(log.length, 1);
  assert.strictEqual(log[0].model, 'sonnet');
  assert.deepStrictEqual(log[0].usage, usage);
  assert.ok(typeof log[0].at === 'string' && log[0].at.length > 0);
});

test('a read where the CLI gives no usage saves the entry without a usage field, never 0', async () => {
  delete process.env.STALLED_CRITICAL_MODEL;
  const task = stalledClaim();
  await readWith(task, claudeReturning({ response: JSON.stringify(GOOD) }));
  const log = task.question.usageLog;
  assert.strictEqual(log.length, 1);
  assert.ok(!('usage' in log[0]), 'usage must be absent when the CLI gave none');
});

test('a read that fails in the claude call still saves an entry, with no usage', async () => {
  delete process.env.STALLED_CRITICAL_MODEL;
  const task = stalledClaim();
  const res = await readWith(task, claudeReturning(new Error('boom')));
  assert.strictEqual(res.outcome, 'passed-up');
  const log = task.question.usageLog;
  assert.strictEqual(log.length, 1);
  assert.strictEqual(log[0].model, 'sonnet');
  assert.ok(!('usage' in log[0]));
});
