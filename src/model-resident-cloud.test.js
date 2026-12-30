'use strict';
// A cloud model has nothing to load into memory: the residency gate must not ask, lock or send a warm-up for it (2026-12-20: escalation lanes waited up to 20 minutes on the warm-up lock).
const test = require('node:test');
const assert = require('node:assert');
const { ensureResident, clearCache } = require('./model-resident.js');

function fakes() {
  const calls = [];
  return {
    calls,
    args: {
      url: 'http://127.0.0.1:1', numCtx: 160000, instancesDir: '/nonexistent',
      fetchFn: async () => { calls.push('ps'); return { ok: true, json: async () => ({ models: [] }) }; },
      post: async () => { calls.push('warm-up'); },
      withLock: async (dir, fn) => { calls.push('lock'); await fn(); },
      log: () => {},
    },
  };
}

for (const model of ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude:sonnet']) {
  test(`no question, lock or warm-up for ${model}`, async () => {
    clearCache();
    const f = fakes();
    assert.deepStrictEqual(await ensureResident({ ...f.args, model }), { skipped: 'cloud-model' });
    assert.deepStrictEqual(f.calls, []);
  });
}

test('a local model is still loaded before work is sent to it', async () => {
  clearCache();
  const f = fakes();
  const r = await ensureResident({ ...f.args, model: 'ornith:35b' });
  assert.strictEqual(r.resident, true);
  assert.deepStrictEqual(f.calls, ['ps', 'lock', 'ps', 'warm-up']);
});
