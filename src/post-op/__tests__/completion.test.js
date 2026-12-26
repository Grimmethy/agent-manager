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

// Fake client: resolves for every role except failRole, which rejects.
function makeClient(failRole) {
  const calls = [];
  return {
    calls,
    async callOnce({ source }) {
      calls.push(source);
      if (source === failRole) throw new Error(`${source} did not answer`);
      return { ok: true };
    },
  };
}

test('a completion event builds one record, dispatches once per role, and starts no timer', async () => {
  const builds = [];
  const client = makeClient(null);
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
      sources,
      client,
      buildPostOpRecord: (id, src) => { builds.push(id); return buildPostOpRecord(id, src); },
    });
  } finally {
    for (const name of names) globalThis[name] = originals[name];
  }
  assert.equal(builds.length, 1);
  assert.deepEqual(client.calls, ['dev-manager', 'ceo']);
  assert.deepEqual(timerCalls, []);
  assert.deepEqual(outcomes, { 'dev-manager': { status: 'sent' }, ceo: { status: 'sent' } });
});

test('a record-builder failure escalates with the error attached and dispatches nothing', async () => {
  const boom = new Error('boom');
  const escalations = [];
  const client = makeClient(null);
  let dispatched = 0;
  const result = await onFeatureCompleted('f1', {
    sources,
    client,
    buildPostOpRecord: () => { throw boom; },
    dispatchPostOp: async () => { dispatched += 1; return {}; },
    escalate: (caseInfo) => { escalations.push(caseInfo); return caseInfo; },
  });
  assert.equal(result, null);
  assert.equal(dispatched, 0);
  assert.equal(client.calls.length, 0);
  assert.equal(escalations.length, 1);
  assert.strictEqual(escalations[0].error, boom);
  assert.equal(escalations[0].featureId, 'f1');
});

test('a role that does not answer is escalated while the other role still completes', async () => {
  const recorded = [];
  setEscalationSink((record) => recorded.push(record));
  const client = makeClient('ceo');
  const outcomes = await onFeatureCompleted('f1', { sources, client });
  assert.equal(outcomes['dev-manager'].status, 'sent');
  assert.equal(outcomes.ceo.status, 'failed');
  assert.deepEqual(client.calls, ['dev-manager', 'ceo']);
  // dispatchPostOp already escalates the failed role, and the completion handler escalates it again.
  // Both records carry the same error object; the count of 2 is the current duplicate, asserted on purpose.
  const ceoRecords = recorded.filter((r) => r.stage === 'dispatch' && r.role === 'ceo');
  assert.equal(ceoRecords.length, 2);
  for (const r of ceoRecords) assert.strictEqual(r.error, outcomes.ceo.error);
  assert.equal(recorded.filter((r) => r.role === 'dev-manager').length, 0);
});
