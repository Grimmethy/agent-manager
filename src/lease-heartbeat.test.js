'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { heartbeat } = require('./lease-heartbeat.js');
const L = require('./lease-ledger.js');

const T0 = Date.UTC(2026, 10, 11, 12, 0, 0);

test('heartbeat returns a new object with expiresAt pushed forward by ttlMs', () => {
  const row = { taskId: 't1', nodeId: 'grimm', state: 'lent', leasedAt: '2026-11-11T12:00:00.000Z' };
  const renewed = heartbeat(row, T0, 60000);
  assert.notEqual(renewed, row, 'returns a new object, not the input');
  assert.equal(renewed.taskId, 't1');
  assert.equal(renewed.nodeId, 'grimm');
  assert.equal(renewed.state, 'lent');
  assert.equal(renewed.leasedAt, '2026-11-11T12:00:00.000Z');
  assert.equal(renewed.expiresAt, '2026-11-11T12:01:00.000Z');
});

test('heartbeat preserves all original fields and adds expiresAt', () => {
  const row = { taskId: 't2', nodeId: 'node1', state: 'lent', leasedAt: '2026-01-01T00:00:00.000Z', lastEvent: 'drafted', customField: 'preserve-me' };
  const renewed = heartbeat(row, T0, 300000);
  assert.equal(renewed.taskId, 't2');
  assert.equal(renewed.nodeId, 'node1');
  assert.equal(renewed.state, 'lent');
  assert.equal(renewed.leasedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(renewed.lastEvent, 'drafted');
  assert.equal(renewed.customField, 'preserve-me');
  assert.equal(renewed.expiresAt, '2026-11-11T12:05:00.000Z');
});

test('heartbeat handles null/undefined row gracefully', () => {
  assert.equal(heartbeat(null, T0, 60000), null);
  assert.equal(heartbeat(undefined, T0, 60000), undefined);
  assert.equal(heartbeat('string', T0, 60000), 'string');
});

test('defaultTtlMs: env override wins when valid positive number', () => {
  const env = { AGENT_MANAGER_LEASE_TTL_MS: '1800000' };
  assert.equal(L.defaultTtlMs(env), 1800000);
  assert.equal(L.defaultTtlMs(env, 'premium'), 1800000);
  assert.equal(L.defaultTtlMs(env, 'standard'), 1800000);
});

test('defaultTtlMs: premium kind returns 1200000ms when no env override', () => {
  const env = {};
  assert.equal(L.defaultTtlMs(env, 'premium'), 1200000);
});

test('defaultTtlMs: default returns 3600000ms for standard kind or no kind', () => {
  const env = {};
  assert.equal(L.defaultTtlMs(env), 3600000);
  assert.equal(L.defaultTtlMs(env, 'standard'), 3600000);
  assert.equal(L.defaultTtlMs(env, undefined), 3600000);
});

test('defaultTtlMs: invalid env values fall through to kind/default', () => {
  const env = { AGENT_MANAGER_LEASE_TTL_MS: 'not-a-number' };
  assert.equal(L.defaultTtlMs(env, 'premium'), 1200000);
  assert.equal(L.defaultTtlMs(env), 3600000);
  const negEnv = { AGENT_MANAGER_LEASE_TTL_MS: '-100' };
  assert.equal(L.defaultTtlMs(negEnv, 'premium'), 1200000);
  const zeroEnv = { AGENT_MANAGER_LEASE_TTL_MS: '0' };
  assert.equal(L.defaultTtlMs(zeroEnv, 'premium'), 1200000);
});

test('defaultTtlMs: unknown kinds fall through to default', () => {
  const env = {};
  assert.equal(L.defaultTtlMs(env, 'unknown'), 3600000);
  assert.equal(L.defaultTtlMs(env, ''), 3600000);
});

test('lendLease uses kind-based TTL when kind is provided', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-heartbeat-'));
  const env = { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: dir };
  const lease = L.lendLease('t1', 'grimm', { now: T0, env, kind: 'premium' });
  assert.equal(lease.expiresAt, '2026-11-11T12:20:00.000Z', 'premium kind gives 20min TTL');
  const defaultLease = L.lendLease('t2', 'grimm', { now: T0, env });
  assert.equal(defaultLease.expiresAt, '2026-11-11T13:00:00.000Z', 'default kind gives 1hr TTL');
});
