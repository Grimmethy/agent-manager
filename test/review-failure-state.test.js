'use strict';

// Review failure-state tests (step 1 of 2). These assert what review-task.js does TODAY.
// Step 2 changes the callers and flips these outcomes.
//
// Isolation: HOME and every state path point at fresh temp directories, set BEFORE
// src/review-task.js is required (ensureRegistered() runs at module load). The model is
// reached only through an injected localMajorityVote, wrapped from stubHost().callModel,
// which throws 'unexpected call' for anything not overridden. Nothing reaches the local model endpoint.

const tmpRoot = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'rfs-'));
process.env.HOME = tmpRoot;
process.env.AGENT_MANAGER_REPO_ROOT = tmpRoot;
process.env.AGENT_MANAGER_PIPELINE_DIR = tmpRoot;
process.env.AGENT_MANAGER_REVIEW_EXECUTED_VERIFY = 'false';
process.env.AGENT_MANAGER_REVIEW_INERT_CHECK = 'false';
process.env.AGENT_MANAGER_REVIEW_SKIPPATH_RULE = 'false';
process.env.AGENT_MANAGER_REVIEW_UNDEFINED_CHECK = 'false';

require('../src/test-tmp-cleanup');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stubHost } = require('./helpers/stub-host.js');
const { reviewTask } = require('../src/review-task.js');

const made = [];
function freshDir(label) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `rfs-${label}-`));
  made.push(d);
  return d;
}

// Invented fixtures only. No real task content.
function extensionTask() {
  return {
    id: 'fixture-extension-should-also',
    domain: 'adhoc',
    title: 'Extend the fixture widget',
    source: 'adhoc',
    status: 'needs-review',
    rawText: 'Extend the fixture widget. It should also log each change. No failure-state answer is given.',
  };
}

function newFeatureTask() {
  return {
    id: 'fixture-new-feature-missing-answer',
    domain: 'adhoc',
    title: 'Add a fixture feature',
    source: 'adhoc',
    status: 'needs-review',
    rawText: 'Add a new fixture feature. No failure-state answer is given.',
  };
}

// Model stub: any call not overridden throws, so an unexpected model call fails the test.
function makeOpts(host, extra = {}) {
  const dirs = {
    repoRoot: freshDir('repo'),
    pipelineDir: freshDir('pipeline'),
    secondBrainDir: freshDir('brain'),
    domainsPath: path.join(tmpRoot, 'task-domains.json'),
    instancesDir: freshDir('instances'),
    deepDiveCoveragePath: path.join(tmpRoot, 'deep-dive-coverage.json'),
  };
  fs.writeFileSync(dirs.domainsPath, '{}');
  return {
    ...dirs,
    localMajorityVote: (args) => host.callModel(args),
    recordModelOutcome: () => {},
    ...extra,
  };
}

// mutation-check: flip by making the review reject a task whose text says "should also" and
// has no failure-state answer. Today it is not rejected for that reason, so this case flips.
test('extension task with a "should also" clause and no failure-state answer', async () => {
  const host = stubHost({ callModel: () => { throw new Error('unexpected call: model call'); } });
  const result = await reviewTask(extensionTask(), makeOpts(host));
  assert.deepEqual(result, {
    succeeded: true,
    verdict: 'needs-work',
    blockedReason: 'the draft is empty: no code and no diff',
    blockedStage: 'review',
    reasons: ['the draft is empty: no code and no diff'],
  });
});

// mutation-check: flip by making a new-feature task without a failure-state answer block at
// review. Today it does not, so this case flips.
test('new-feature task missing the failure-state answer', async () => {
  const host = stubHost({ callModel: () => { throw new Error('unexpected call: model call'); } });
  const result = await reviewTask(newFeatureTask(), makeOpts(host));
  assert.deepEqual(result, {
    succeeded: true,
    verdict: 'needs-work',
    blockedReason: 'the draft is empty: no code and no diff',
    blockedStage: 'review',
    reasons: ['the draft is empty: no code and no diff'],
  });
});

// mutation-check: flip by making a repeated review of the unchanged task return a different
// result, or make a second model call, from the first. Today both reviews match.
test('repeated review of the unchanged extension task gives the same result', async () => {
  let calls = 0;
  const host = stubHost({ callModel: () => { calls += 1; throw new Error('unexpected call: model call'); } });
  const first = await reviewTask(extensionTask(), makeOpts(host));
  const second = await reviewTask(extensionTask(), makeOpts(host));
  assert.deepEqual(first.verdict, 'needs-work');
  assert.deepEqual(second, first);
  assert.equal(calls, 0);
});

process.on('exit', () => {
  for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* ignore */ } }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
