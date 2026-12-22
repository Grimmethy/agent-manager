'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { overCap, countImplementPasses, parseCap, ENV_VAR, DEFAULT_CAP } = require('./cloud-pass-cap.js');

const CLOUD = { id: 'worker-cloud2', cloud: true };
const LOCAL = { id: 'worker-3090' };
const adhocAttempt = () => ({ attemptNo: 1, tiers: [{ tier: 'local-agentic-write', blocked: true }], outcome: 'blocked' });
const stdAttempt = () => ({ attemptNo: 1, implement: { chars: 10 }, tiers: [], outcome: 'blocked' });
const planOnly = () => ({ attemptNo: 1, plan: { degenerate: true }, tiers: [], outcome: 'blocked' });
const withPasses = (n, make = adhocAttempt) => ({ id: 't', draftAttempts: Array.from({ length: n }, make) });

test('the setting: default 3; 0 and off turn the cap off; junk and negatives fall back to the default; a fraction is floored', () => {
  assert.equal(DEFAULT_CAP, 3);
  assert.deepEqual([undefined, '', '  ', 'abc', '-2'].map((v) => parseCap({ [ENV_VAR]: v })), [3, 3, 3, 3, 3]);
  assert.deepEqual(['0', 'off', ' OFF '].map((v) => parseCap({ [ENV_VAR]: v })), [0, 0, 0]);
  assert.deepEqual(['1', '5', '4.9', 7].map((v) => parseCap({ [ENV_VAR]: v })), [1, 5, 4, 7]);
  assert.equal(parseCap(undefined), 3);
});

test('an implement pass is counted for the adhoc ladder (tiers) and for the standard path (implement), on any lane; a plan-only attempt is not', () => {
  assert.equal(countImplementPasses(withPasses(4)), 4);
  assert.equal(countImplementPasses(withPasses(2, stdAttempt)), 2);
  assert.equal(countImplementPasses(withPasses(3, planOnly)), 0);
  assert.equal(countImplementPasses({ draftAttempts: [adhocAttempt(), planOnly(), stdAttempt(), null, { collapsed: true, tiers: [{ tier: 'x' }] }] }), 3);
  assert.equal(countImplementPasses({}), 0);
  assert.equal(countImplementPasses(null), 0);
  assert.equal(countImplementPasses({ draftAttempts: 'x' }), 0);
});

test('over the cap only for a cloud lane at or past the cap; a local lane is never over; the cap can be changed or switched off', () => {
  assert.deepEqual(overCap({ task: withPasses(2), lane: CLOUD, env: {} }), { over: false, passes: 2, cap: 3 });
  assert.deepEqual(overCap({ task: withPasses(3), lane: CLOUD, env: {} }), { over: true, passes: 3, cap: 3 });
  assert.deepEqual(overCap({ task: withPasses(43), lane: LOCAL, env: {} }), { over: false, passes: 43, cap: 3 });
  assert.equal(overCap({ task: withPasses(43), lane: null, env: {} }).over, false);
  assert.equal(overCap({ task: withPasses(43), lane: { id: 'x', cloud: 'yes' }, env: {} }).over, false, 'only cloud: true');
  assert.deepEqual(overCap({ task: withPasses(9), lane: CLOUD, env: { [ENV_VAR]: 'off' } }), { over: false, passes: 9, cap: 0 });
  assert.equal(overCap({ task: withPasses(1), lane: CLOUD, env: { [ENV_VAR]: '1' } }).over, true);
  assert.equal(overCap({ task: withPasses(4), lane: CLOUD, env: { [ENV_VAR]: '5' } }).over, false);
  assert.equal(overCap({ task: { id: 'fresh' }, lane: CLOUD, env: {} }).over, false);
});
