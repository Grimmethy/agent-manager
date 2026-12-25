'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { takeAction } = require('./manager-action.js');
const { actionRoutes } = require('./manager-action-routes.js');

function fakeHistory() {
  const calls = [];
  const appendHistory = (taskId, event, fields) => {
    calls.push({ taskId, event, fields });
    return true;
  };
  return { calls, appendHistory };
}

test('a movedOn route result comes back unchanged, with folder and text', async () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-action-test-'));
  try {
    let requests = 0;
    const hist = fakeHistory();
    const routes = actionRoutes({
      text: 'fix it',
      project: '/repo',
      pipelineDir,
      find: () => ({ state: 'pending', data: {} }),
      request: async () => {
        requests += 1;
        return { status: 200, json: {} };
      },
    });
    const out = await takeAction(
      { task: { id: 'T1' }, action: 'correction', reason: 'the cause is fixed', by: 'dev-manager' },
      { ...routes, readChain: () => ({ ownerOnlyKinds: [] }), appendHistory: hist.appendHistory },
    );
    assert.deepEqual(out, { ok: false, movedOn: true, folder: 'pending', reason: 'the task is now in pending', text: 'fix it' });
    assert.equal(requests, 0);
    assert.equal(hist.calls.length, 0);
  } finally {
    fs.rmSync(pipelineDir, { recursive: true, force: true });
  }
});

test('an HTTP 409 refusal comes back as a refusal with its reason', async () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-action-test-'));
  try {
    let requests = 0;
    const hist = fakeHistory();
    const routes = actionRoutes({
      text: 'fix it',
      project: '/repo',
      pipelineDir,
      find: () => ({ state: 'blocked', data: {} }),
      request: async () => {
        requests += 1;
        return { status: 409, json: { error: 'task already requeued' } };
      },
    });
    const out = await takeAction(
      { task: { id: 'T2' }, action: 'correction', reason: 'the cause is fixed', by: 'dev-manager' },
      { ...routes, readChain: () => ({ ownerOnlyKinds: [] }), appendHistory: hist.appendHistory },
    );
    assert.deepEqual(out, { ok: false, refusedBy: 'route', reason: 'task already requeued' });
    assert.equal(requests, 1);
    assert.equal(hist.calls.length, 1);
    assert.equal(hist.calls[0].event, 'manager-action-refused');
    assert.equal(hist.calls[0].fields.refusal, 'task already requeued');
  } finally {
    fs.rmSync(pipelineDir, { recursive: true, force: true });
  }
});

test('leave with a reason writes one left-alone line, calls no route and leaves the task unchanged', async () => {
  const task = { id: 'T3', premiumPriority: false };
  const before = JSON.stringify(task);
  const hist = fakeHistory();
  let routeCalls = 0;
  const routes = {
    appendHistory: hist.appendHistory,
    readChain: () => ({ ownerOnlyKinds: [] }),
    pin: async () => { routeCalls += 1; return { ok: true }; },
  };
  const out = await takeAction({ task, action: 'leave', reason: 'the lane is working on it', by: 'dev-manager' }, routes);
  assert.equal(out.ok, true);
  assert.equal(out.action, 'leave');
  assert.equal(routeCalls, 0);
  assert.equal(hist.calls.length, 1);
  assert.equal(hist.calls[0].event, 'manager-action-left-alone');
  assert.equal(hist.calls[0].fields.reason, 'the lane is working on it');
  assert.equal(JSON.stringify(task), before);
});

test('leave without a reason is refused as input', async () => {
  const hist = fakeHistory();
  const out = await takeAction({ task: { id: 'T4' }, action: 'leave', by: 'dev-manager' }, { appendHistory: hist.appendHistory, readChain: () => ({ ownerOnlyKinds: [] }) });
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'input');
  assert.equal(hist.calls.length, 1);
  assert.equal(hist.calls[0].event, 'manager-action-refused');
});

test('premium on a premium task is refused, names leave, and calls no route', async () => {
  const hist = fakeHistory();
  let routeCalls = 0;
  const routes = {
    appendHistory: hist.appendHistory,
    readChain: () => ({ ownerOnlyKinds: [] }),
    premium: async () => { routeCalls += 1; return { ok: true }; },
  };
  const out = await takeAction({ task: { id: 'T5', premiumPriority: true }, action: 'premium', reason: 'r', by: 'dev-manager' }, routes);
  assert.equal(out.ok, false);
  assert.equal(out.refusedBy, 'premium-already-set');
  assert.match(out.reason, /leave/);
  assert.equal(routeCalls, 0);
});
