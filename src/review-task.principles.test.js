'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// review-task.js: a principle refusal reaches the caller through reviewTask() with reasons[0] equal to blockedReason, naming the P-number.

process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || require('node:os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_PIPELINE_DIR || require('node:os').tmpdir();

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const reviewTask = require('./review-task.js');
const { clearRegistry, registerTaskSource } = require('./task-source-registry.js');

const PRINCIPLES = `---\nname: principles\n---\n# Principles\n\n## P-1 Triggers, not polls\nRule: Wake on events, not timers.\nWhy: Polling wastes cycles.\nPlan question: What event wakes this?\nReview check: no timers\nSource: ADR-0024\n`;

test('reviewTask: a principle refusal keeps reasons[0] equal to blockedReason and names the P-number', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-principles-'));
  const principlesFile = path.join(dir, 'SKILL.md');
  fs.writeFileSync(principlesFile, PRINCIPLES);
  const repoRoot = path.join(dir, 'repo');
  const secondBrainDir = path.join(dir, 'sb');
  const pipelineDir = path.join(dir, 'pipeline');
  for (const d of [repoRoot, secondBrainDir, pipelineDir]) fs.mkdirSync(d);
  const domainsPath = path.join(dir, 'task-domains.json');
  fs.writeFileSync(domainsPath, JSON.stringify({ default: { workDirKind: 'repoRoot', successCheck: 'git-branch-diff' } }));
  clearRegistry();
  registerTaskSource('rt_principles', { priority: 5, next: () => null });
  const task = { id: 'rt-p1', domain: 'default', source: 'rt_principles', title: 't', planResponse: 'p', abCallId: 'call-rt', history: [], promptContext: {},
    implementResponse: '[{"mode":"create","file":"good.js","content":"module.exports = 1;\\n"}]',
    rawDiff: 'diff --git a/src/foo.js b/src/foo.js\n+setInterval(tick);', plan: { principles: [{ id: 'P-1', answer: '' }] } };
  const saved = process.env.AGENT_MANAGER_PRINCIPLES_PATH;
  process.env.AGENT_MANAGER_PRINCIPLES_PATH = principlesFile;
  let result;
  try {
    result = await reviewTask.reviewTask(task, { repoRoot, secondBrainDir, domainsPath, pipelineDir,
      recordModelOutcome: () => {}, localMajorityVote: async () => { throw new Error('no vote expected'); } });
  } finally {
    if (saved === undefined) delete process.env.AGENT_MANAGER_PRINCIPLES_PATH; else process.env.AGENT_MANAGER_PRINCIPLES_PATH = saved;
    clearRegistry();
  }
  assert.equal(result.verdict, 'needs-work');
  assert.equal(result.reasons[0], result.blockedReason);
  assert.match(result.reasons[0], /P-1/);
});
