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

test('the restart step runs after the sync with heartbeatOk true, and also when the registry did not answer (heartbeatOk false, no sync)', async () => {
  const steps = [];
  const restartStep = async (a) => { steps.push(a); };
  const answered = [];
  await main({ AGENT_MANAGER_CODE_PULL: 'on', AGENT_MANAGER_PIPELINE_DIR: '/pipe' }, () => {}, () => {}, { runOnce: async () => SENT, syncCode: async () => { answered.push('sync'); }, restartStep });
  await main({ AGENT_MANAGER_CODE_PULL: 'on', AGENT_MANAGER_PIPELINE_DIR: '/pipe' }, () => {}, () => {}, { runOnce: async () => ({ sent: false, applied: 'none', reason: 'x' }), syncCode: async () => { answered.push('sync'); }, restartStep });
  assert.deepEqual(answered, ['sync']);
  assert.deepEqual(steps.map((a) => a.heartbeatOk), [true, false]);
  assert.equal(steps[0].pipelineDir, '/pipe');
  assert.equal(steps[0].nodeRepoDir, path.resolve(__dirname, '..'));
});

test('the restart step is not called with the variable off, and a throwing step is one stderr line with the exit code and printed line unchanged', async () => {
  let called = 0;
  await main({}, () => {}, () => {}, { runOnce: async () => SENT, syncCode: async () => {}, restartStep: async () => { called += 1; } });
  assert.equal(called, 0);
  const lines = [];
  const errs = [];
  const code = await main({ AGENT_MANAGER_CODE_PULL: 'on' }, (s) => lines.push(s), (s) => errs.push(s), { runOnce: async () => SENT, syncCode: async () => {}, restartStep: async () => { throw new Error('step exploded'); } });
  assert.equal(code, 0);
  assert.deepEqual(lines, [JSON.stringify(SENT)]);
  assert.deepEqual(errs, ['code restart: step exploded']);
});

test('the lane feed runs only with AGENT_MANAGER_LANE_FEED exactly on, after the sync, with the pipeline dir, and a failure is one stderr line', async () => {
  for (const value of [undefined, '', 'off', 'ON', 'true']) {
    let called = 0;
    await main({ AGENT_MANAGER_LANE_FEED: value }, () => {}, () => {}, { runOnce: async () => SENT, feedLanes: async () => { called += 1; } });
    assert.equal(called, 0);
  }
  const order = [];
  const args = [];
  await main({ AGENT_MANAGER_LANE_FEED: 'on', AGENT_MANAGER_CODE_PULL: 'on', AGENT_MANAGER_PIPELINE_DIR: '/pipe' }, () => order.push('out'), () => {}, {
    runOnce: async () => SENT, syncCode: async () => { order.push('sync'); }, restartStep: async () => { order.push('restart'); }, feedLanes: async (a) => { order.push('feed'); args.push(a); },
  });
  assert.deepEqual(order, ['out', 'sync', 'restart', 'feed']);
  assert.equal(args[0].pipelineDir, '/pipe');
  const lines = [];
  const errs = [];
  const code = await main({ AGENT_MANAGER_LANE_FEED: 'on' }, (s) => lines.push(s), (s) => errs.push(s), { runOnce: async () => SENT, feedLanes: async () => { throw new Error('feed exploded'); } });
  assert.equal(code, 0);
  assert.deepEqual(lines, [JSON.stringify(SENT)]);
  assert.deepEqual(errs, ['lane feed: feed exploded']);
});

test('the lease hand-back runs only with AGENT_MANAGER_LEASE_HANDBACK exactly on and an answered heartbeat, after the feed, and a failure is one stderr line', async () => {
  for (const value of [undefined, '', 'off', 'ON', 'true']) {
    let called = 0;
    await main({ AGENT_MANAGER_LEASE_HANDBACK: value }, () => {}, () => {}, { runOnce: async () => SENT, handBack: async () => { called += 1; } });
    assert.equal(called, 0);
  }
  let unanswered = 0;
  await main({ AGENT_MANAGER_LEASE_HANDBACK: 'on' }, () => {}, () => {}, { runOnce: async () => ({ sent: false, applied: 'none', reason: 'x' }), handBack: async () => { unanswered += 1; } });
  assert.equal(unanswered, 0);
  const order = [];
  const args = [];
  await main({ AGENT_MANAGER_LEASE_HANDBACK: 'on', AGENT_MANAGER_LANE_FEED: 'on', AGENT_MANAGER_PIPELINE_DIR: '/pipe' }, () => order.push('out'), () => {}, {
    runOnce: async () => SENT, feedLanes: async () => { order.push('feed'); }, handBack: async (a) => { order.push('handback'); args.push(a); },
  });
  assert.deepEqual(order, ['out', 'feed', 'handback']);
  assert.equal(args[0].pipelineDir, '/pipe');
  const lines = [];
  const errs = [];
  const code = await main({ AGENT_MANAGER_LEASE_HANDBACK: 'on' }, (s) => lines.push(s), (s) => errs.push(s), { runOnce: async () => SENT, handBack: async () => { throw new Error('handback exploded'); } });
  assert.equal(code, 0);
  assert.deepEqual(lines, [JSON.stringify(SENT)]);
  assert.deepEqual(errs, ['lease hand-back: handback exploded']);
});

test('the lane feed gets the concurrencyCap of this heartbeat as escalationCap, and null when wok did not answer', async () => {
  const args = [];
  const feedLanes = async (a) => { args.push(a); };
  await main({ AGENT_MANAGER_LANE_FEED: 'on' }, () => {}, () => {}, { runOnce: async () => ({ ...SENT, concurrencyCap: 3 }), feedLanes });
  await main({ AGENT_MANAGER_LANE_FEED: 'on' }, () => {}, () => {}, { runOnce: async () => ({ sent: false, applied: 'none', reason: 'could not reach wok' }), feedLanes });
  assert.deepEqual(args.map((a) => a.escalationCap), [3, null]);
});
