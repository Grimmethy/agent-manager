'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { main, syncAfterHeartbeat } = require('./node-heartbeat.js');

const SENT = { sent: true, applied: 'none', status: 200, globalPause: false };
function harness(extra = {}) {
  const lines = [];
  const errs = [];
  const calls = [];
  const syncCode = async (args) => { calls.push(args); if (extra.syncThrows) throw new Error('sync exploded'); return { result: 'current' }; };
  const runOnce = async () => extra.result || SENT;
  return { lines, errs, calls, run: (env) => main(env, (s) => lines.push(s), (s) => errs.push(s), { runOnce, syncCode }) };
}

test('the variable unset, empty, off or another case: no sync is called and the result is exactly as before', async () => {
  for (const value of [undefined, '', 'off', 'ON', 'dry_run']) {
    const h = harness();
    const code = await h.run({ AGENT_MANAGER_CODE_PULL: value });
    assert.equal(code, 0);
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.lines, [JSON.stringify(SENT)]);
    assert.deepEqual(h.errs, []);
  }
});

test('dry-run and on call the sync once with the settings, the checkout this file runs from and the pipeline dir', async () => {
  for (const value of ['dry-run', 'on']) {
    const h = harness();
    const env = { AGENT_MANAGER_CODE_PULL: value, AGENT_MANAGER_PIPELINE_DIR: '/pipe', AGENT_MANAGER_NODE_ID: 'grimm' };
    assert.equal(await h.run(env), 0);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].env, env);
    assert.equal(h.calls[0].pipelineDir, '/pipe');
    assert.equal(h.calls[0].nodeRepoDir, path.resolve(__dirname, '..'));
    assert.deepEqual(h.lines, [JSON.stringify(SENT)]);
  }
});

test('no sync when the registry did not answer (sent false)', async () => {
  const h = harness({ result: { sent: false, applied: 'none', reason: 'could not reach wok: x' } });
  assert.equal(await h.run({ AGENT_MANAGER_CODE_PULL: 'on' }), 0);
  assert.equal(h.calls.length, 0);
});

test('a usage error still exits 2 and syncs nothing', async () => {
  const h = harness({ result: { usage: true, error: 'missing settings: AGENT_MANAGER_NODE_ID' } });
  assert.equal(await h.run({ AGENT_MANAGER_CODE_PULL: 'on' }), 2);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.errs, ['missing settings: AGENT_MANAGER_NODE_ID']);
});

test('a sync that throws changes neither the exit code nor the printed line; it is one stderr line', async () => {
  const h = harness({ syncThrows: true });
  assert.equal(await h.run({ AGENT_MANAGER_CODE_PULL: 'on' }), 0);
  assert.deepEqual(h.lines, [JSON.stringify(SENT)]);
  assert.deepEqual(h.errs, ['code sync: sync exploded']);
});

test('the result line is printed before the sync starts', async () => {
  const order = [];
  const out = (s) => order.push('out');
  await main({ AGENT_MANAGER_CODE_PULL: 'on' }, out, () => {}, { runOnce: async () => SENT, syncCode: async () => { order.push('sync'); } });
  assert.deepEqual(order, ['out', 'sync']);
});

test('off never loads the sync module: the require is lazy and inside the guarded call', () => {
  const src = fs.readFileSync(path.join(__dirname, 'node-heartbeat.js'), 'utf8');
  assert.equal((src.match(/node-code-sync-run/g) || []).length, 2);
  assert.match(src, /syncCode \|\| require\('\.\/node-code-sync-run\.js'\)\.syncCode/);
  assert.equal(typeof syncAfterHeartbeat, 'function');
});
