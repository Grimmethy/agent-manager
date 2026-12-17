'use strict';

const test = require('node:test');
const assert = require('node:assert');
const client = require('./local-client.js');
const history = require('./pipeline-history.js');
const gpuGuard = require('./gpu-guard.js');
const { planChainAtQueue } = require('./chain-cut-at-queue.js');

// Stubs callOnce and logPipelineEvent on their module objects for the duration of run(),
// then restores the originals, so no live model or real log is touched.
async function withStubs(callOnceImpl, run) {
  const savedCallOnce = client.callOnce;
  const savedLog = history.logPipelineEvent;
  const calls = [];
  const logs = [];
  client.callOnce = async (opts) => {
    calls.push(opts);
    return callOnceImpl(opts);
  };
  history.logPipelineEvent = (...args) => {
    logs.push(args);
    return true;
  };
  try {
    await run({ calls, logs });
  } finally {
    client.callOnce = savedCallOnce;
    history.logPipelineEvent = savedLog;
  }
}

function queuedRecord(extra = {}) {
  return { id: 'T-1', title: 'Do the thing', description: 'details', ...extra };
}

test('success: stores a queued chain with ids, clears cutPending, logs nothing', async () => {
  await withStubs(
    () => ({ response: JSON.stringify({ steps: [{ title: 'first' }, { title: 'second' }] }) }),
    async ({ calls, logs }) => {
      const rec = queuedRecord({ cutPending: true });
      const result = await planChainAtQueue(rec, { pipelineDir: '/tmp/unused' });

      assert.equal(result.ok, true);
      assert.equal(rec.cutPending, false);
      assert.equal(rec.chain.length, 2);
      for (const step of rec.chain) {
        assert.ok(typeof step.id === 'string' && step.id.length > 0);
        assert.equal(step.status, 'queued');
      }
      assert.equal(rec.chain[0].title, 'first');
      assert.equal(rec.chain[1].title, 'second');

      assert.equal(calls.length, 1);
      for (const key of ['model', 'numCtx', 'keep_alive', 'keepAlive', 'timeoutMs']) {
        assert.ok(!(key in calls[0]), `callOnce must not receive ${key}`);
      }
      assert.equal(logs.length, 0);
    },
  );
});

test('planner throws: cutPending true, no chain, one log entry', async () => {
  await withStubs(
    () => { throw new Error('boom'); },
    async ({ logs }) => {
      const rec = queuedRecord({ chain: [{ id: 'old', title: 'stale', status: 'queued' }] });
      const result = await planChainAtQueue(rec, { pipelineDir: '/tmp/unused' });

      assert.equal(result.ok, false);
      assert.equal(result.reason, 'planner-error');
      assert.equal(rec.cutPending, true);
      assert.equal('chain' in rec, false);
      assert.equal(logs.length, 1);
      assert.equal(logs[0][1], 'chain-cut-at-queue');
      assert.equal(logs[0][2].reason, 'planner-error');
    },
  );
});

test('empty step title: treated as invalid output, cutPending true, no chain', async () => {
  await withStubs(
    () => ({ response: JSON.stringify({ steps: [{ title: '   ' }] }) }),
    async ({ logs }) => {
      const rec = queuedRecord();
      const result = await planChainAtQueue(rec, { pipelineDir: '/tmp/unused' });

      assert.equal(result.ok, false);
      assert.equal(result.reason, 'invalid-output');
      assert.equal(rec.cutPending, true);
      assert.equal('chain' in rec, false);
      assert.equal(logs.length, 1);
    },
  );
});

test('non-JSON output: treated as invalid output, cutPending true, no chain', async () => {
  await withStubs(
    () => ({ response: 'here are some steps' }),
    async ({ logs }) => {
      const rec = queuedRecord();
      const result = await planChainAtQueue(rec, { pipelineDir: '/tmp/unused' });

      assert.equal(result.ok, false);
      assert.equal(rec.cutPending, true);
      assert.equal('chain' in rec, false);
      assert.equal(logs.length, 1);
    },
  );
});

test('no free model (Forge lease held): cutPending true, no chain, one log entry', async () => {
  await withStubs(
    () => { throw new gpuGuard.ForgePauseError(); },
    async ({ logs }) => {
      const rec = queuedRecord();
      const result = await planChainAtQueue(rec, { pipelineDir: '/tmp/unused' });

      assert.equal(result.ok, false);
      assert.equal(result.reason, 'no-free-model');
      assert.equal(rec.cutPending, true);
      assert.equal('chain' in rec, false);
      assert.equal(logs.length, 1);
      assert.equal(logs[0][2].reason, 'no-free-model');
    },
  );
});
