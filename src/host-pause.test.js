'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// rx580 FF-3: a lane whose model runs on another machine sees that machine's site-in-use pause through wok's node registry (src/host-pause.js), the
// registry remembers when the pause began (src/node-registry.js pausedSince), lanes.json can name the host (src/lanes.js "node"), and a lane whose host is
// paused claims nothing from the dispatch queue (src/dispatch-claim.js).
// Run: node --test src/host-pause.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { hostPause, laneHostPause, watchHostPause, main } = require('./host-pause.js');
const registry = require('./node-registry.js');

const NOW = Date.parse('2026-12-09T09:00:00Z');
function nodesEnv(nodes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-pause-'));
  if (nodes) fs.writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify(nodes));
  return { AGENT_MANAGER_NODES_DIR: dir };
}
const ago = (min) => new Date(NOW - min * 60 * 1000).toISOString();

test('a fresh heartbeat that says paused is a host pause, with the time the pause began', () => {
  const env = nodesEnv({ grimm: { id: 'grimm', paused: true, lastSeen: ago(1), pausedSince: ago(3) } });
  assert.deepEqual(hostPause('grimm', env, NOW), { node: 'grimm', since: ago(3), reason: 'site in use' });
});

test('without pausedSince the pause is dated by the heartbeat that reported it', () => {
  const env = nodesEnv({ grimm: { id: 'grimm', paused: true, lastSeen: ago(1) } });
  assert.equal(hostPause('grimm', env, NOW).since, ago(1));
});

test('not paused, unknown node, stale heartbeat, missing registry and a bad id are all NOT paused', () => {
  assert.equal(hostPause('grimm', nodesEnv({ grimm: { paused: false, lastSeen: ago(1) } }), NOW), null);
  assert.equal(hostPause('other', nodesEnv({ grimm: { paused: true, lastSeen: ago(1) } }), NOW), null);
  assert.equal(hostPause('grimm', nodesEnv({ grimm: { paused: true, lastSeen: ago(6) } }), NOW), null, 'stale after the 5 minute default');
  assert.equal(hostPause('grimm', { ...nodesEnv({ grimm: { paused: true, lastSeen: ago(6) } }), AGENT_MANAGER_NODE_STALE_MIN: '10' }, NOW).node, 'grimm');
  assert.equal(hostPause('grimm', nodesEnv(null), NOW), null);
  assert.equal(hostPause('../x', nodesEnv({ '../x': { paused: true, lastSeen: ago(1) } }), NOW), null);
  assert.equal(hostPause('grimm', nodesEnv({ grimm: { paused: true, lastSeen: 'garbage' } }), NOW), null);
});

test('laneHostPause follows the lane to its node; a lane without a node is never host-paused', () => {
  const env = nodesEnv({ grimm: { paused: true, lastSeen: ago(1) } });
  const lanes = { 'worker-rx580': { id: 'worker-rx580', node: 'grimm' }, 'worker-3090': { id: 'worker-3090' } };
  const deps = { laneById: (id) => lanes[id] || null };
  assert.equal(laneHostPause('worker-rx580', env, NOW, deps).node, 'grimm');
  assert.equal(laneHostPause('worker-3090', env, NOW, deps), null);
  assert.equal(laneHostPause('worker-nope', env, NOW, deps), null);
  assert.equal(laneHostPause('worker-rx580', env, NOW, { laneById: () => { throw new Error('boom'); } }), null);
});

test('watchHostPause calls back once when the registry turns paused, and not after close', async () => {
  const env = nodesEnv({ grimm: { paused: false, lastSeen: new Date().toISOString() } });
  const seen = [];
  const w = watchHostPause('grimm', (info) => seen.push(info), env);
  fs.writeFileSync(path.join(env.AGENT_MANAGER_NODES_DIR, 'nodes.json'), JSON.stringify({ grimm: { paused: false, lastSeen: new Date().toISOString() } }));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(seen.length, 0, 'a change that is not a pause does not fire');
  fs.writeFileSync(path.join(env.AGENT_MANAGER_NODES_DIR, 'nodes.json'), JSON.stringify({ grimm: { paused: true, lastSeen: new Date().toISOString() } }));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].node, 'grimm');
  fs.writeFileSync(path.join(env.AGENT_MANAGER_NODES_DIR, 'nodes.json'), JSON.stringify({ grimm: { paused: true, lastSeen: new Date().toISOString() } }));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(seen.length, 1, 'fires once');
  w.close();

  const seen2 = [];
  const w2 = watchHostPause('grimm', (info) => seen2.push(info), env, { check: () => ({ node: 'grimm' }), watch: () => ({ close() {}, on() {} }) });
  w2.close();
  w2.fire();
  assert.equal(seen2.length, 0, 'closed watch never fires');
});

test('watchHostPause with no registry directory does not throw and never fires', () => {
  const w = watchHostPause('grimm', () => assert.fail('fired'), { AGENT_MANAGER_NODES_DIR: path.join(os.tmpdir(), 'no-such-dir-host-pause') });
  w.close();
});

test('the CLI exits 1 with no output for a lane that is not paused and 2 on bad usage', () => {
  assert.equal(main(['lane', 'worker-no-such-lane']), 1);
  assert.equal(main([]), 2);
});

test('the registry keeps pausedSince for the whole pause episode and drops it on resume', () => {
  const env = nodesEnv({});
  registry.registerNode({ id: 'grimm', address: '10.0.0.2' }, env);
  registry.recordHeartbeat({ id: 'grimm', paused: true }, env, NOW);
  assert.equal(registry.loadNodes(env).grimm.pausedSince, new Date(NOW).toISOString());
  registry.recordHeartbeat({ id: 'grimm', paused: true }, env, NOW + 60000);
  assert.equal(registry.loadNodes(env).grimm.pausedSince, new Date(NOW).toISOString(), 'kept while still paused');
  registry.recordHeartbeat({ id: 'grimm', paused: false }, env, NOW + 120000);
  assert.equal('pausedSince' in registry.loadNodes(env).grimm, false);
  registry.recordHeartbeat({ id: 'grimm', paused: true }, env, NOW + 180000);
  assert.equal(registry.loadNodes(env).grimm.pausedSince, new Date(NOW + 180000).toISOString(), 'a new episode starts a new time');
});

test('lanes.json "node" names the model host: lane.node and AGENT_MANAGER_LANE_NODE; a bad id or a cloud lane with a node is skipped', () => {
  const { getLanes } = require('./lanes.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lanes-node-'));
  const file = path.join(dir, 'lanes.json');
  fs.writeFileSync(file, JSON.stringify([
    { gpu: 'rx580', ollamaUrl: 'http://10.0.0.2:11434', model: 'm', node: 'grimm' },
    { gpu: 'p40', ollamaUrl: 'http://10.0.0.3:11434', model: 'm' },
    { gpu: 'bad', ollamaUrl: 'http://10.0.0.4:11434', model: 'm', node: 'Not Valid' },
    { id: 'worker-cloudx', gpu: 'cloudx', ollamaUrl: 'http://127.0.0.1:7480', model: 'm', provider: 'cloud', node: 'grimm' },
  ]));
  const lanes = getLanes({ AGENT_MANAGER_LANES_PATH: file, AGENT_MANAGER_LOCAL_GPU: 'host' });
  const by = Object.fromEntries(lanes.map((l) => [l.id, l]));
  assert.equal(by['worker-rx580'].node, 'grimm');
  assert.equal(by['worker-rx580'].env.AGENT_MANAGER_LANE_NODE, 'grimm');
  assert.equal(by['worker-p40'].node, undefined);
  assert.equal(by['worker-p40'].env.AGENT_MANAGER_LANE_NODE, undefined);
  assert.equal(by['worker-bad'], undefined);
  assert.equal(by['worker-cloudx'], undefined);
});

test('dispatchClaimNext gives a lane whose model host is paused nothing, and leaves the queue untouched', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-hostpause-'));
  const prev = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(tmp, 'dispatch-queue.json');
  try {
    const { dispatchClaimNext } = require('./dispatch-claim');
    const { writeQueue, readQueue } = require('./dispatch-queue-store');
    writeQueue([{ id: require('crypto').randomUUID(), taskId: 't-1', project: 'p', laneTypes: ['all'], size: 'normal', reason: 'r' }]);
    const base = { instancesDir: path.join(tmp, 'instances'), now: NOW };
    const lane = { id: 'worker-rx580', node: 'grimm' };
    assert.equal(dispatchClaimNext('worker-rx580', 'adhoc', { ...base, laneLookup: () => lane, hostPause: () => ({ node: 'grimm' }) }), null);
    assert.equal(readQueue()[0].claimedBy, undefined, 'queue untouched');
    assert.equal(fs.existsSync(path.join(tmp, 'dispatch-queue.lock')), false, 'no lock taken');
    const got = dispatchClaimNext('worker-rx580', 'adhoc', { ...base, laneLookup: () => lane, hostPause: () => null });
    assert.equal(got.taskId, 't-1', 'claims again once the host is quiet');
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE; else process.env.AGENT_MANAGER_DISPATCH_QUEUE = prev;
  }
});
