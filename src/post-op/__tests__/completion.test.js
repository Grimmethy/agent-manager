'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { onFeatureCompleted } = require('../completion.js');
const { buildPostOpRecord } = require('../record-builder.js');
const { setEscalationSink } = require('../escalation.js');

afterEach(() => setEscalationSink(null));

const sources = {
  triesPerPiece: () => ({ p1: 1, p2: 2 }),
  firstTryPasses: () => 1,
  stalls: () => [{ durationMs: 5, actor: 'dev-manager' }],
  tokensByModel: () => ({ local: 100 }),
  earlierFixes: () => [{ id: 'fix-1', count: 1 }],
};

// Fake client: answers with text for every role except failRole, which rejects.
function makeClient(failRole) {
  const calls = [];
  return {
    calls,
    async callOnce({ source }) {
      calls.push(source);
      if (source === failRole) throw new Error(`${source} did not answer`);
      return { response: `answer from ${source}` };
    },
  };
}

// Fake append: collects rows in memory, so no real jsonl is written.
function makeAppend() {
  const rows = [];
  return { rows, append: (row) => rows.push(row) };
}

test('a completion event builds one record, dispatches once per role, appends one row, and starts no timer', async () => {
  const builds = [];
  const client = makeClient(null);
  const { rows, append } = makeAppend();
  const timerCalls = [];
  const names = ['setInterval', 'setTimeout', 'setImmediate'];
  const originals = {};
  for (const name of names) {
    originals[name] = globalThis[name];
    globalThis[name] = (...args) => {
      timerCalls.push(name);
      return originals[name](...args);
    };
  }
  let outcomes;
  try {
    outcomes = await onFeatureCompleted('f1', {
      sources: Promise.resolve(sources),
      client,
      append,
      buildPostOpRecord: (id, src) => { builds.push(id); return buildPostOpRecord(id, src); },
    });
  } finally {
    for (const name of names) globalThis[name] = originals[name];
  }
  assert.equal(builds.length, 1);
  assert.deepEqual(client.calls, ['dev-manager', 'ceo']);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].featureId, 'f1');
  assert.deepEqual(timerCalls, []);
  assert.equal(outcomes['dev-manager'].status, 'sent');
  assert.equal(outcomes.ceo.status, 'sent');
});

test('a record-builder failure escalates once with the error attached and asks no role', async () => {
  const boom = new Error('boom');
  const escalations = [];
  const client = makeClient(null);
  const { rows, append } = makeAppend();
  const result = await onFeatureCompleted('f1', {
    sources,
    client,
    append,
    buildPostOpRecord: () => { throw boom; },
    escalate: (caseInfo) => { escalations.push(caseInfo); return caseInfo; },
  });
  assert.equal(result, null);
  assert.equal(client.calls.length, 0);
  assert.equal(rows.length, 0);
  assert.equal(escalations.length, 1);
  assert.strictEqual(escalations[0].error, boom);
  assert.equal(escalations[0].featureId, 'f1');
});

test('a role that errors is escalated once, and the other role answer is in the appended row', async () => {
  const recorded = [];
  setEscalationSink((record) => recorded.push(record));
  const client = makeClient('ceo');
  const { rows, append } = makeAppend();
  const outcomes = await onFeatureCompleted('f1', { sources, client, append });
  assert.equal(outcomes['dev-manager'].status, 'sent');
  assert.equal(outcomes.ceo.status, 'failed');
  assert.deepEqual(client.calls, ['dev-manager', 'ceo']);
  // Escalated exactly once, for the failed role only.
  const ceoRecords = recorded.filter((r) => r.role === 'ceo');
  assert.equal(ceoRecords.length, 1);
  assert.equal(ceoRecords[0].stage, 'dispatch');
  assert.equal(recorded.filter((r) => r.role === 'dev-manager').length, 0);
  // The row carries the other role's answer and the failed role's error.
  assert.equal(rows.length, 1);
  assert.equal(rows[0].answers['dev-manager'].status, 'sent');
  assert.equal(rows[0].answers['dev-manager'].answer, 'answer from dev-manager');
  assert.equal(rows[0].answers.ceo.status, 'failed');
  assert.equal(rows[0].answers.ceo.error, 'ceo did not answer');
});
