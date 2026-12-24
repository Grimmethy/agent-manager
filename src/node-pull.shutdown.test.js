'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Clean-shutdown gate of src/node-pull.js (FF-2/2e): a 'shutting-down' event holds back recovery (SSH / Wake-on-LAN), a crash (no event) does not,
// and the next successful registry reply clears the flag. Pure state only: no network, no SSH, no Wake-on-LAN.

const test = require('node:test');
const assert = require('node:assert/strict');
const { pullOnce, makeState, onRegistryEvent, clearOnSuccess, recoveryAllowed, applyRegistryReply } = require('./node-pull.js');

const TARGET = 'target-node';
const OTHER = 'other-node';
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const quiet = { log: () => {} };

test('a shutting-down event suppresses recovery and records one recovery-suppressed entry', () => {
  const state = makeState();
  assert.equal(onRegistryEvent(state, { id: TARGET, event: 'shutting-down' }, T0, TARGET), true);
  assert.equal(state.wokShuttingDown, true);
  assert.equal(recoveryAllowed(state, TARGET, { now: T0, ...quiet, configuredTarget: TARGET }), false);
  assert.equal(state.recoverySuppressedCount, 1);
  assert.equal(state.recoverySuppressed.length, 1);
  assert.equal(state.recoverySuppressed[0].type, 'recovery-suppressed');
  assert.equal(state.recoverySuppressed[0].id, TARGET);
});

test('a crash with no event leaves recovery allowed, even after failed fetches', async () => {
  const state = makeState();
  for (let i = 0; i < 3; i += 1) {
    const r = await pullOnce({ env: {}, deps: { log: () => {}, now: () => T0 }, state });
    assert.ok(r.error);
  }
  assert.equal(state.consecutiveFailures, 3);
  assert.equal(recoveryAllowed(state, TARGET, { now: T0, ...quiet, configuredTarget: TARGET }), true);
  assert.equal(state.recoverySuppressedCount, 0);
});

test('the flag clears on the next success and recovery is allowed again', () => {
  const state = makeState();
  onRegistryEvent(state, { id: TARGET, event: 'shutting-down' }, T0, TARGET);
  clearOnSuccess(state);
  assert.equal(state.wokShuttingDown, false);
  assert.equal(state.wokShuttingDownSince, null);
  assert.equal(recoveryAllowed(state, TARGET, { now: T0, ...quiet }), true);
});

test('a successful registry reply without shuttingDown clears the flag; one that names it sets it', () => {
  const state = makeState();
  applyRegistryReply(state, { ok: true, shuttingDown: { id: TARGET, at: '2026-12-01T12:00:00.000Z' } }, T0, TARGET);
  assert.equal(state.wokShuttingDown, true);
  assert.equal(state.wokShuttingDownSince, '2026-12-01T12:00:00.000Z');
  applyRegistryReply(state, { ok: true, task: null }, T0, TARGET);
  assert.equal(state.wokShuttingDown, false);
});

test('an event from another node does not suppress the target', () => {
  const state = makeState();
  assert.equal(onRegistryEvent(state, { id: OTHER, event: 'shutting-down' }, T0, TARGET), false);
  assert.equal(recoveryAllowed(state, TARGET, { now: T0, ...quiet, configuredTarget: TARGET }), true);
  assert.equal(state.recoverySuppressedCount, 0);
});

test('a successful pullOnce clears the flag', async (t) => {
  const state = makeState();
  onRegistryEvent(state, { id: TARGET, event: 'shutting-down' }, T0, TARGET);
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pull-shutdown-'));
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, 'tok\n');
  const env = { AGENT_MANAGER_CLAIM_URL: 'http://registry.invalid/claim', AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile, AGENT_MANAGER_RECOVERY_TARGET_ID: TARGET };
  const fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, task: null, retryAfterSec: 60 }) });
  const r = await pullOnce({ env, deps: { fetch, log: () => {}, now: () => T0 }, state });
  assert.equal(r.task, null);
  assert.equal(state.wokShuttingDown, false);
});
