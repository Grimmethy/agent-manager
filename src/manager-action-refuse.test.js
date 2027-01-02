'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { takeAction } = require('./manager-action.js');

// Stub routes only: no queue file is touched. 'merge' is in REFUSED_NAMES, so the refusal happens before any route or chain read.
const task = { id: 't-1' };

test('refusal still resolves to ok:false when appendHistory throws', async () => {
  const routes = {
    appendHistory: async () => { throw new Error('disk full'); },
    readChain: () => ({ ownerOnlyKinds: [] }),
  };
  const result = await takeAction({ task, action: 'merge', reason: 'x', by: 'dev-manager' }, routes);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.refusedBy, 'name');
  assert.strictEqual(result.reason, 'merge: refused by name, not a dev-manager action');
  assert.strictEqual(result.historyWritten, false);
});

test('refusal is unchanged when appendHistory succeeds', async () => {
  const written = [];
  const routes = {
    appendHistory: async (taskId, event) => { written.push(event); return true; },
    readChain: () => ({ ownerOnlyKinds: [] }),
  };
  const result = await takeAction({ task, action: 'merge', reason: 'x', by: 'dev-manager' }, routes);
  assert.deepStrictEqual(result, { ok: false, refusedBy: 'name', reason: 'merge: refused by name, not a dev-manager action' });
  assert.deepStrictEqual(written, ['manager-action-refused']);
});
