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
