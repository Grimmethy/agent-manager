'use strict';
require('./test-tmp-cleanup');

// node-pull recovery trigger (FF-2/2f): a thrown claim fetch counts as a failure; from the 3rd on, the wok recovery step runs unless a clean
// shutdown is announced (recoveryAllowed). A successful fetch calls reset(). Injected fetch and a fake recovery: no ssh, no wake.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pullOnce, makeState, onRegistryEvent } = require('./node-pull.js');

const TARGET = 'target-node';
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const quiet = { log: () => {}, now: () => T0 };

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pull-recover-'));
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, 'tok\n');
  return {
    AGENT_MANAGER_CLAIM_URL: 'http://registry.invalid/claim',
    AGENT_MANAGER_PIPELINE_DIR: dir,
    AGENT_MANAGER_NODE_ID: 'grimm',
    AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile,
    AGENT_MANAGER_RECOVERY_TARGET_ID: TARGET,
  };
}

function fakeRecovery() {
  const calls = { recover: 0, reset: 0 };
  return {
    calls,
    recover: async () => { calls.recover += 1; return { action: 'woke' }; },
    reset: () => { calls.reset += 1; },
  };
}

const throwingFetch = async () => { throw new Error('fetch failed'); };
const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, task: null, retryAfterSec: 60 }) });

test('no recovery on failures 1 and 2', async () => {
  const env = setupEnv();
  const wok = fakeRecovery();
  const state = makeState();
  for (let i = 0; i < 2; i += 1) {
    await pullOnce({ env, deps: { ...quiet, fetch: throwingFetch, wokRecover: wok }, state });
  }
  assert.equal(state.consecutiveFailures, 2);
  assert.equal(wok.calls.recover, 0);
});

test('recovery runs on the 3rd consecutive thrown fetch failure', async () => {
  const env = setupEnv();
  const wok = fakeRecovery();
  const state = makeState();
  for (let i = 0; i < 3; i += 1) {
    await pullOnce({ env, deps: { ...quiet, fetch: throwingFetch, wokRecover: wok }, state });
  }
  assert.equal(wok.calls.recover, 1);
});

test('recovery is tried again on each failure step from the 3rd on', async () => {
  const env = setupEnv();
  const wok = fakeRecovery();
  const state = makeState();
  for (let i = 0; i < 5; i += 1) {
    await pullOnce({ env, deps: { ...quiet, fetch: throwingFetch, wokRecover: wok }, state });
  }
  assert.equal(wok.calls.recover, 3);
});

test('a non-thrown failure (HTTP error) does not trigger recovery', async () => {
  const env = setupEnv();
  const wok = fakeRecovery();
  const state = makeState();
  const httpError = async () => ({ ok: false, status: 500 });
  for (let i = 0; i < 3; i += 1) {
    await pullOnce({ env, deps: { ...quiet, fetch: httpError, wokRecover: wok }, state });
  }
  assert.equal(state.consecutiveFailures, 3);
  assert.equal(wok.calls.recover, 0);
});

test('no SSH or wake while wokShuttingDown is set; recovery-suppressed is recorded', async () => {
  const env = setupEnv();
  const wok = fakeRecovery();
  const state = makeState();
  onRegistryEvent(state, { id: TARGET, event: 'shutting-down' }, T0, TARGET);
  for (let i = 0; i < 3; i += 1) {
    await pullOnce({ env, deps: { ...quiet, fetch: throwingFetch, wokRecover: wok }, state });
  }
  assert.equal(wok.calls.recover, 0);
  assert.equal(state.recoverySuppressedCount, 1);
  assert.equal(state.recoverySuppressed[0].type, 'recovery-suppressed');
});

test('the next successful fetch calls reset() and restarts the failure count', async () => {
  const env = setupEnv();
  const wok = fakeRecovery();
  const state = makeState();
  for (let i = 0; i < 3; i += 1) {
    await pullOnce({ env, deps: { ...quiet, fetch: throwingFetch, wokRecover: wok }, state });
  }
  assert.equal(wok.calls.recover, 1);
  await pullOnce({ env, deps: { ...quiet, fetch: okFetch, wokRecover: wok }, state });
  assert.equal(wok.calls.reset, 1);
  assert.equal(state.consecutiveFailures, 0);
  for (let i = 0; i < 2; i += 1) {
    await pullOnce({ env, deps: { ...quiet, fetch: throwingFetch, wokRecover: wok }, state });
  }
  assert.equal(wok.calls.recover, 1);
});
