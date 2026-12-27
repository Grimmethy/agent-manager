'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const registryPath = require.resolve('./node-registry.js');
const ledgerPath = require.resolve('./lease-ledger.js');
const capPath = require.resolve('./node-cap.js');

// Stub the registry and lease-ledger reads via require.cache, then load a fresh node-cap.js bound to the stubs.
function loadCap({ nodes = {}, leases = [] } = {}) {
  require.cache[registryPath] = { id: registryPath, filename: registryPath, loaded: true, exports: { loadNodes: () => nodes } };
  require.cache[ledgerPath] = { id: ledgerPath, filename: ledgerPath, loaded: true, exports: { listLeases: () => leases } };
  delete require.cache[capPath];
  return require('./node-cap.js');
}

test('grimm registered concurrencyCap is returned', () => {
  const cap = loadCap({ nodes: { grimm: { concurrencyCap: 4 } } });
  assert.equal(cap.resolveNodeCap('grimm', { AGENT_MANAGER_NODE_MAX_OUTSTANDING: '9' }), 4);
});

test('a missing or invalid concurrencyCap falls back to AGENT_MANAGER_NODE_MAX_OUTSTANDING', () => {
  const env = { AGENT_MANAGER_NODE_MAX_OUTSTANDING: '7' };
  const bad = [undefined, null, 0, -1, 'x', NaN];
  for (const v of bad) {
    const cap = loadCap({ nodes: { grimm: { concurrencyCap: v } } });
    assert.equal(cap.resolveNodeCap('grimm', env), 7, `value ${String(v)}`);
  }
  const cap = loadCap({ nodes: {} });
  assert.equal(cap.resolveNodeCap('unregistered', env), 7);
});

test('with AGENT_MANAGER_NODE_MAX_OUTSTANDING unset the result is 3', () => {
  const cap = loadCap({ nodes: { grimm: { concurrencyCap: null } } });
  assert.equal(cap.resolveNodeCap('grimm', {}), 3);
  assert.equal(cap.resolveNodeCap('missing', {}), 3);
});

test('countOutstandingLent counts only unexpired lent rows for the node', () => {
  const leases = [
    { nodeId: 'grimm', state: 'lent', expiresAt: new Date(5000).toISOString() },
    { nodeId: 'grimm', state: 'lent', expiresAt: new Date(1000).toISOString() },
    { nodeId: 'grimm', state: 'lent', expiresAt: new Date(3000).toISOString() },
    { nodeId: 'grimm', state: 'returned', expiresAt: new Date(9000).toISOString() },
    { nodeId: 'other', state: 'lent', expiresAt: new Date(9000).toISOString() },
  ];
  const cap = loadCap({ leases });
  assert.equal(cap.countOutstandingLent('grimm', 3000, {}), 1);
});

test('a row with an unparseable expiresAt counts as outstanding', () => {
  const leases = [{ nodeId: 'grimm', state: 'lent', expiresAt: 'not-a-date' }];
  const cap = loadCap({ leases });
  assert.equal(cap.countOutstandingLent('grimm', 3000, {}), 1);
});
