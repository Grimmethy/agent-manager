'use strict';

// Unit tests for the degenerate-revision retry in runCritiqueAndRevision. The local call is stubbed, so
// no model or live system is reached.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT
  || fs.mkdtempSync(path.join(os.tmpdir(), 'impl-critique-revision-'));

const { runCritiqueAndRevision } = require('./implement-critique.js');

// Stub call: answers the 'critique' stage with a real finding, then the 'revise' stage from a script.
function harness(reviseScript) {
  const revises = [];
  const resolvedLocalCall = async ({ stage }) => {
    if (stage === 'critique') return { response: 'The draft misses the null check.', degenerate: false };
    if (stage === 'revise') {
      revises.push(stage);
      return reviseScript[revises.length - 1];
    }
    throw new Error(`unexpected stage ${stage}`);
  };
  return {
    revises,
    opts: {
      maybeLocked: (isLocal, fn) => fn(),
      resolvedCallIsLocal: false,
      resolvedLocalCall,
      profileSupportsThink: false,
      attempt: {},
      recordModelCall: null,
    },
  };
}

function makeTask() {
  return {
    id: 'revision-test-1',
    source: 'code_review',
    title: 'revision test',
    planResponse: 'plan text',
    implementResponse: 'original draft',
    promptContext: {},
  };
}

test('degenerate revision then clean retry: retry output is used and the original draft is not kept', async () => {
  const task = makeTask();
  const h = harness([
    { response: '', degenerate: 'empty' },
    { response: '[{"file":"a.js"}]', degenerate: false },
  ]);
  await runCritiqueAndRevision(task, h.opts);
  assert.strictEqual(h.revises.length, 2, 'exactly two revise calls: the first and one retry');
  assert.strictEqual(task.implementResponse, '[{"file":"a.js"}]');
  assert.strictEqual(task.revisionApplied, true);
  assert.strictEqual(task.critiqueUnresolved, undefined);
});

test('both revisions degenerate: findings are recorded as unresolved and a history event is appended', async () => {
  const task = makeTask();
  const h = harness([
    { response: '', degenerate: 'empty' },
    { response: '', degenerate: 'empty' },
  ]);
  await runCritiqueAndRevision(task, h.opts);
  assert.strictEqual(h.revises.length, 2, 'exactly two revise calls, no more');
  assert.strictEqual(task.critiqueUnresolved, true);
  assert.strictEqual(task.implementResponse, 'original draft', 'original draft is kept, not silently passed as revised');
  assert.strictEqual(h.opts.attempt.critique.unresolved, true, 'attempt record carries the unresolved flag');
  assert.ok(JSON.stringify(task).includes('UNRESOLVED'), 'a history event names the unresolved critique');
});
