'use strict';

// HUB1339 3/3: zero-hit empty grounding -- needs-regrounding, broadened requeue search, second zero hit blocks.
// HOME and every state path point at fresh mkdtemp dirs; call/callOnce are stubbed to count and throw, so no model call can reach 127.0.0.1:11434.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
process.env.HOME = tmp('eg-home-');
process.env.AGENT_MANAGER_REPO_ROOT = tmp('eg-repo-');
process.env.AGENT_MANAGER_PIPELINE_DIR = tmp('eg-pipe-');

const client = require('../src/local-client.js');
let modelCalls = 0;
const forbidModelCall = () => { modelCalls++; throw new Error('model call attempted in empty-grounding test'); };
client.call = forbidModelCall;
client.callOnce = forbidModelCall;

const { clearRegistry, registerTaskSource } = require('../src/task-source-registry.js');
const gates = require('../src/review-deterministic-gates.js');
const { runHarnessSearch } = require('../src/lib/harness-search.js');

const SOURCE = 'eg_src';

function makeTask(over = {}) {
  return {
    id: 'EGX-100',
    title: 'Empty grounding probe',
    source: SOURCE,
    abCallId: 'call-eg',
    history: [],
    planResponse: 'QUERY: alpha beta',
    promptContext: {},
    implementResponse: '',
    ...over,
  };
}

function gateCtx(task) {
  return {
    task,
    factCheck: { flags: [] },
    factCheckVerdict: 'pass',
    repoRootForCheck: os.tmpdir(),
    factCheckExtraRoots: [],
    groundingRef: null,
    pipelineDir: process.env.AGENT_MANAGER_PIPELINE_DIR,
    recordModelOutcome: () => {},
    trimmedImplResponse: '',
    effectivelyEmpty: true,
    isProposalNotClaim: false,
  };
}

function withEmptySource(fn) {
  clearRegistry();
  registerTaskSource(SOURCE, { priority: 5, next: () => null, emptyApproval: true });
  try { return fn(); } finally { clearRegistry(); }
}

test('(a) an empty response with zero hits leaves the task in needs-regrounding', () => withEmptySource(() => {
  const task = makeTask({ promptContext: { harnessHits: 0 } });
  const r = gates.emptyOutcomeGate(gateCtx(task));
  assert.equal(r.verdict, 'blocked');
  assert.equal(task.nextState, 'needs-regrounding');
  assert.equal(task.emptyGrounding.attemptCount, 1);
  assert.equal(modelCalls, 0);
}));

test('(b) a requeue after zero hits runs a search with a different strategy, built from title and id tokens', async () => {
  const queried = [];
  const fetch = (queries) => { queried.push(queries); return { hits: [], files: [] }; };

  const first = makeTask();
  await runHarnessSearch('archImport', first, { archImportFetch: fetch, roots: [] });
  assert.equal(first.promptContext.searchStrategy, 'initial');
  assert.deepEqual(queried[0], ['alpha beta']);

  const requeued = makeTask({ emptyGrounding: { attemptCount: 1, zeroHitQuery: 'alpha beta', strategy: 'initial' } });
  await runHarnessSearch('archImport', requeued, { archImportFetch: fetch, roots: [] });
  assert.equal(requeued.promptContext.searchStrategy, 'broadened');
  assert.notEqual(requeued.promptContext.searchStrategy, first.promptContext.searchStrategy);
  assert.equal(queried[1].length, 1);
  assert.match(queried[1][0], /EGX/);
  assert.match(queried[1][0], /100/);
  assert.match(queried[1][0], /Empty/);
  assert.equal(modelCalls, 0);
});

test('(c) a second zero-hit result blocks with a reason containing empty-grounding', () => withEmptySource(() => {
  const task = makeTask({ promptContext: { harnessHits: 0 }, emptyGrounding: { attemptCount: 1, zeroHitQuery: 'alpha beta', strategy: 'initial' } });
  const r = gates.emptyOutcomeGate(gateCtx(task));
  assert.equal(r.verdict, 'blocked');
  assert.match(r.blockedReason, /empty-grounding/);
  assert.equal(task.nextState, undefined);
  assert.equal(modelCalls, 0);
}));
