'use strict';

// Background arrival path of pullOnce (step 3 of 4): with background true, pullOnce returns { task, arriving: true } at once, arrivals for one repo url run one after the other,
// a settle removes the id and calls state.onArrival, and a rejection goes through failure(). Without background, pullOnce awaits arrive() as before.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pullOnce, makeState } = require('./node-pull.js');

const REMOTE = 'https://example.invalid/acme/repo.git';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Lets queued promise callbacks and the settle handlers run.
const tick = () => new Promise((r) => setImmediate(r));

function setup(tasks, ensureRepo) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-test-'));
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, 'tok\n');
  const env = {
    AGENT_MANAGER_CLAIM_URL: 'http://claim.invalid/claim',
    AGENT_MANAGER_PIPELINE_DIR: path.join(dir, 'pipeline'),
    AGENT_MANAGER_NODE_ID: 'node-a',
    AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile,
  };
  const queue = tasks.slice();
  const written = [];
  const deps = {
    fetch: async () => {
      const task = queue.shift();
      const body = { ok: true, task, lease: { id: 'L' }, repo: { remoteUrl: REMOTE } };
      return { ok: true, status: 200, json: async () => body };
    },
    ensureRepo,
    archiveOldCopies: () => {},
    writeAdhoc: (pipelineDir, record) => { written.push(record.id); return true; },
    log: () => {},
    heldIds: () => [],
  };
  return { env, deps, written, state: makeState() };
}

test('background: returns { task, arriving: true } before arrive() settles, and holds the id while pending', async () => {
  const gate = deferred();
  let onArrivalCalls = 0;
  const { env, deps, state } = setup([{ id: 'T1' }], async () => { await gate.promise; return { path: '/unused' }; });
  state.onArrival = () => { onArrivalCalls += 1; };
  const res = await pullOnce({ env, deps, state, background: true });
  assert.equal(res.arriving, true);
  assert.equal(res.task.id, 'T1');
  assert.equal(state.arrivals.get('T1'), REMOTE);
  assert.equal(onArrivalCalls, 0);
  gate.resolve();
  await tick();
  assert.equal(state.arrivals.has('T1'), false);
  assert.equal(onArrivalCalls, 1);
});

test('background: two arrivals for one repo url run one after the other', async () => {
  const started = [];
  const gates = [deferred(), deferred()];
  let n = 0;
  const { env, deps, state } = setup([{ id: 'A' }, { id: 'B' }], async () => {
    const i = n;
    n += 1;
    started.push(i);
    await gates[i].promise;
    return { path: '/unused' };
  });
  await pullOnce({ env, deps, state, background: true });
  await pullOnce({ env, deps, state, background: true });
  await tick();
  assert.deepEqual(started, [0]);
  gates[0].resolve();
  await tick();
  await tick();
  assert.deepEqual(started, [0, 1]);
  gates[1].resolve();
  await tick();
  assert.equal(state.arrivals.size, 0);
});

test('background: a rejected arrival goes through failure() with failureReasonOf(e), and onArrival still runs', async () => {
  let onArrivalCalls = 0;
  const { env, deps, state } = setup([{ id: 'R' }], async () => {
    throw Object.assign(new Error('clone broke'), { code: 'ECLONE' });
  });
  state.onArrival = () => { onArrivalCalls += 1; };
  await pullOnce({ env, deps, state, background: true });
  await tick();
  assert.equal(state.arrivals.size, 0);
  assert.equal(onArrivalCalls, 1);
  assert.equal(state.lastFailureReason, 'ECLONE: clone broke');
  assert.equal(state.consecutiveFailures, 1);
});

test('without background, pullOnce awaits arrive() and returns the task with no arriving flag', async () => {
  const { env, deps, written, state } = setup([{ id: 'F' }], async () => ({ path: '/unused' }));
  const res = await pullOnce({ env, deps, state });
  assert.equal(res.task.id, 'F');
  assert.equal(res.arriving, undefined);
  assert.deepEqual(written, ['F']);
  assert.equal(state.arrivals.size, 0);
});
