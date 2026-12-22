'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { feedLanes, escalationCounts, gatewaysPlanLimit, LOG_FILE } = require('./node-lane-feed');

function setup(lanes = ['worker-cloud', 'worker-cloud4']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-lane-feed-'));
  const pipe = path.join(root, 'pipe');
  for (const f of ['pending', 'adhoc']) fs.mkdirSync(path.join(pipe, 'queue', f), { recursive: true });
  const write = (folder, id, fields, secsAgo = 0) => {
    const file = path.join(pipe, 'queue', folder, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ id, ...fields }));
    const t = Date.now() / 1000 - secsAgo;
    fs.utimesSync(file, t, t);
  };
  const stamped = (folder, id, secsAgo = 0) => write(folder, id, { leasedTo: 'grimm', pinnedWorker: 'grimm' }, secsAgo);
  const state = { off: new Set([...lanes, 'worker-3090']), pins: new Set(), pinCalls: [], settles: 0, refuse: new Set(), asked: [], gatewayDown: false, carryLanes: new Set() };
  const deps = {
    env: { AGENT_MANAGER_NODE_ID: 'grimm' },
    escalationCap: 3,
    listPins: () => [...state.pins].map((laneId) => ({ laneId, ...(state.carryLanes.has(laneId) ? { modelOverride: { model: 'm' } } : {}) })),
    pipelineDir: pipe,
    now: () => Date.parse('2026-12-03T10:00:00Z'),
    settle: () => { state.settles += 1; },
    lanes: () => [...lanes.map((id) => ({ id, provider: 'cloud' })), { id: 'worker-3090', provider: 'ollama' }],
    servedModels: async (lane) => { state.asked.push(lane.id); if (state.gatewayDown) throw new Error('connect ECONNREFUSED'); return ['claude-haiku-5-5', 'claude-sonnet-5-5']; },
    isOff: (id) => state.off.has(id),
    readPin: (id) => (state.pins.has(id) ? { laneId: id } : null),
    pin: (taskId, laneId, o) => {
      state.pinCalls.push({ taskId, laneId, queueDir: o.queueDir, model: o.model });
      if (state.refuse.has(taskId)) throw new Error(`'${taskId}' is refused`);
      state.pins.add(laneId);
      if (o.model) state.carryLanes.add(laneId);
      state.off.delete(laneId);
    },
  };
  return { root, pipe, write, stamped, state, deps, log: () => { try { return fs.readFileSync(path.join(pipe, 'instances', LOG_FILE), 'utf8'); } catch (e) { return ''; } }, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('two free lanes and three stamped tasks feed the two oldest; settle ran first', async () => {
  const w = setup();
  w.stamped('pending', 't-new', 10);
  w.stamped('pending', 't-oldest', 300);
  w.stamped('adhoc', 't-middle', 100);
  const r = await feedLanes(w.deps);
  assert.deepEqual(r.fed, [{ taskId: 't-oldest', laneId: 'worker-cloud' }, { taskId: 't-middle', laneId: 'worker-cloud4' }]);
  assert.equal(w.state.settles, 1);
  assert.equal(w.state.pinCalls[0].queueDir, path.join(w.pipe, 'queue'));
  assert.match(w.log(), /pinned t-oldest -> worker-cloud\n.*pinned t-middle -> worker-cloud4\n/s);
  w.cleanup();
});

test('a lane that is on or already pinned, and a lane that is not a cloud lane, is never fed', async () => {
  const w = setup();
  w.state.off.delete('worker-cloud');
  w.state.pins.add('worker-cloud4');
  w.stamped('pending', 't1');
  assert.deepEqual((await feedLanes(w.deps)).fed, []);
  assert.equal(w.state.pinCalls.length, 0);
  w.cleanup();
});

test('a task that is unstamped, stamped for another node, or leased to another node is never pinned', async () => {
  const w = setup();
  w.write('pending', 't-plain', {});
  w.write('pending', 't-other-stamp', { leasedTo: 'grimm', pinnedWorker: 'other' });
  w.write('pending', 't-other-lease', { leasedTo: 'other', pinnedWorker: 'grimm' });
  w.write('pending', 't-stamp-only', { pinnedWorker: 'grimm' });
  fs.writeFileSync(path.join(w.pipe, 'queue', 'pending', 'broken.json'), '{nope');
  assert.deepEqual(await feedLanes(w.deps), { fed: [], skipped: [] });
  assert.equal(w.state.pinCalls.length, 0);
  w.cleanup();
});

test('a refused pin skips that task, drops that lane for this call, and the next task takes the next lane', async () => {
  const w = setup();
  w.stamped('pending', 't-bad', 300);
  w.stamped('pending', 't-good', 100);
  w.state.refuse.add('t-bad');
  const r = await feedLanes(w.deps);
  assert.deepEqual(r.fed, [{ taskId: 't-good', laneId: 'worker-cloud4' }]);
  assert.deepEqual(r.skipped, [{ taskId: 't-bad', laneId: 'worker-cloud', reason: "'t-bad' is refused" }]);
  assert.match(w.log(), /skipped t-bad \(lane worker-cloud dropped for this call\): 't-bad' is refused/);
  w.cleanup();
});

test('no node id or no pipeline dir does nothing, not even a settle', async () => {
  const w = setup();
  w.stamped('pending', 't1');
  assert.deepEqual(await feedLanes({ ...w.deps, env: {} }), { fed: [], skipped: [] });
  assert.deepEqual(await feedLanes({ ...w.deps, pipelineDir: undefined }), { fed: [], skipped: [] });
  assert.equal(w.state.settles, 0);
  w.cleanup();
});

test('an exception (settle throws) is returned as a skipped entry and audited, never thrown', async () => {
  const w = setup();
  w.stamped('pending', 't1');
  const r = await feedLanes({ ...w.deps, settle: () => { throw new Error('settle exploded'); } });
  assert.deepEqual(r.fed, []);
  assert.equal(r.skipped[0].reason, 'settle exploded');
  assert.match(w.log(), /error: settle exploded/);
  w.cleanup();
});

test('a stamped carry naming a carryModel the gateway lists is pinned with that model; a plain stamp is pinned with none and no gateway call', async () => {
  const w = setup();
  w.write('pending', 't-carry', { leasedTo: 'grimm', pinnedWorker: 'grimm', carryModel: 'claude-sonnet-5-5' }, 300);
  w.stamped('pending', 't-plain', 100);
  const r = await feedLanes(w.deps);
  assert.deepEqual(r.fed, [{ taskId: 't-carry', laneId: 'worker-cloud', model: 'claude-sonnet-5-5' }, { taskId: 't-plain', laneId: 'worker-cloud4' }]);
  assert.equal(w.state.pinCalls[0].model, 'claude-sonnet-5-5');
  assert.equal(w.state.pinCalls[1].model, undefined);
  assert.deepEqual(w.state.asked, ['worker-cloud']);
  assert.match(w.log(), /pinned t-carry -> worker-cloud on claude-sonnet-5-5\n/);
  w.cleanup();
});

test('a carryModel the gateway does not list, a gateway that does not answer, or a bad model name refuses the pin with the reason and drops the lane', async () => {
  const w = setup(['worker-cloud', 'worker-cloud4', 'worker-cloud5']);
  w.write('pending', 't-opus', { leasedTo: 'grimm', pinnedWorker: 'grimm', carryModel: 'claude-opus-5-5' }, 300);
  w.write('pending', 't-bad-name', { leasedTo: 'grimm', pinnedWorker: 'grimm', carryModel: 'x; rm -rf /' }, 200);
  w.stamped('pending', 't-plain', 100);
  const r = await feedLanes(w.deps);
  assert.equal(w.state.pinCalls.length, 1);
  assert.deepEqual(r.fed, [{ taskId: 't-plain', laneId: 'worker-cloud5' }]);
  assert.match(r.skipped[0].reason, /serves claude-haiku-5-5, claude-sonnet-5-5, not claude-opus-5-5; the pin is refused/);
  assert.equal(r.skipped[0].laneId, 'worker-cloud');
  assert.match(r.skipped[1].reason, /is not a model name/);
  w.state.gatewayDown = true;
  w.state.pins.clear(); w.state.off.add('worker-cloud5'); w.state.pinCalls.length = 0;
  fs.unlinkSync(path.join(w.pipe, 'queue', 'pending', 't-plain.json'));
  fs.unlinkSync(path.join(w.pipe, 'queue', 'pending', 't-bad-name.json'));
  const r2 = await feedLanes(w.deps);
  assert.deepEqual(r2.fed, []);
  assert.match(r2.skipped[0].reason, /did not list its models \(connect ECONNREFUSED\); the pin is refused/);
  assert.equal(w.state.pinCalls.length, 0);
  w.cleanup();
});

test('one lane per carry up to the cap: with the cap reached a carry is held and its lane goes to the next plain task; an unknown cap holds every carry', async () => {
  const w = setup(['worker-cloud', 'worker-cloud4', 'worker-cloud5']);
  const carry = (id, secsAgo) => w.write('pending', id, { leasedTo: 'grimm', pinnedWorker: 'grimm', carryModel: 'claude-sonnet-5-5' }, secsAgo);
  carry('t-c1', 500); carry('t-c2', 400); carry('t-c3', 300);
  w.stamped('pending', 't-plain', 100);
  const r = await feedLanes({ ...w.deps, escalationCap: 2 });
  assert.deepEqual(r.fed.map((f) => [f.taskId, f.laneId]), [['t-c1', 'worker-cloud'], ['t-c2', 'worker-cloud4'], ['t-plain', 'worker-cloud5']]);
  assert.deepEqual(r.skipped, [{ taskId: 't-c3', reason: "2 carries in flight, the node's concurrencyCap is 2; it waits for one to finish" }]);
  assert.match(w.log(), /held t-c3: 2 of 2 carries in flight/);
  // carries already in flight from an earlier heartbeat count too
  const w2 = setup(['worker-cloud', 'worker-cloud4']);
  w2.state.pins.add('worker-cloud5'); w2.state.carryLanes.add('worker-cloud5');
  w2.write('pending', 't-c', { leasedTo: 'grimm', pinnedWorker: 'grimm', carryModel: 'claude-sonnet-5-5' });
  assert.deepEqual((await feedLanes({ ...w2.deps, escalationCap: 1 })).fed, []);
  assert.equal((await feedLanes({ ...w2.deps, escalationCap: 2 })).fed.length, 1);
  // no registry reply this heartbeat: carries wait, plain stamps still go
  const w3 = setup();
  w3.write('pending', 't-c', { leasedTo: 'grimm', pinnedWorker: 'grimm', carryModel: 'claude-sonnet-5-5' }, 300);
  w3.stamped('pending', 't-plain', 100);
  for (const cap of [null, undefined, 0, 'x']) {
    const r3 = await feedLanes({ ...w3.deps, escalationCap: cap });
    assert.match(r3.skipped[0].reason, /concurrencyCap is unknown/);
    w3.state.pins.clear(); w3.state.off.add('worker-cloud');
  }
  assert.deepEqual(w3.state.pinCalls.map((c) => c.taskId), ['t-plain', 't-plain', 't-plain', 't-plain']);
  w.cleanup(); w2.cleanup(); w3.cleanup();
});

test('escalationCounts reports the carry pins in flight and the cloud lanes that are off and unpinned', () => {
  const w = setup(['worker-cloud', 'worker-cloud4', 'worker-cloud5']);
  w.state.pins.add('worker-cloud'); w.state.carryLanes.add('worker-cloud'); w.state.off.delete('worker-cloud');
  w.state.pins.add('worker-cloud4');
  assert.deepEqual(escalationCounts(w.deps), { inFlight: 1, freeLanes: 1 });
  w.cleanup();
});

test('the source never switches a lane on itself, has no timer, and writes nothing but its audit line', async () => {
  const src = fs.readFileSync(path.join(__dirname, 'node-lane-feed.js'), 'utf8');
  assert.doesNotMatch(src, /setDisabled|setInterval|setTimeout\(|child_process|unlinkSync|renameSync|--force/);
});

test('gatewaysPlanLimit returns the first plan-limit marker a cloud lane gateway shows, asks each gateway once, and treats a silent one as no marker', async () => {
  const lanes = () => [
    { id: 'worker-cloud4', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7453/' },
    { id: 'worker-cloud4b', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7453' },
    { id: 'worker-cloud5', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7454' },
    { id: 'worker-cloud6', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7455' },
    { id: 'worker-3090', provider: 'ollama', ollamaUrl: 'http://127.0.0.1:11434' },
  ];
  const asked = [];
  const limit = { window: 'five-hour', resetsAt: null };
  const health = { 'http://127.0.0.1:7453': { ok: true }, 'http://127.0.0.1:7455': { ok: true, planLimit: limit } };
  const fetchHealth = async (url) => { asked.push(url); if (url.endsWith('7454')) throw new Error('ECONNREFUSED'); return health[url]; };
  assert.deepEqual(await gatewaysPlanLimit({ lanes, fetchHealth }), limit);
  assert.deepEqual(asked, ['http://127.0.0.1:7453', 'http://127.0.0.1:7454', 'http://127.0.0.1:7455']);
  delete health['http://127.0.0.1:7455'].planLimit;
  assert.equal(await gatewaysPlanLimit({ lanes, fetchHealth }), null);
  assert.equal(asked.includes('http://127.0.0.1:11434'), false, 'a local-model lane is not a gateway');
});

test('gatewaysPlanLimit skips a marker whose resetsAt has passed (the gateway keeps it until its next successful call) and keeps one still ahead or without a time', async () => {
  const lanes = () => [{ id: 'worker-cloud5', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7454' }, { id: 'worker-cloud6', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7455' }];
  const now = () => Date.parse('2026-12-10T04:10:00Z');
  const stale = { window: 'five-hour', resetsAt: '2026-11-26T03:30:00.000Z' };
  const health = { 'http://127.0.0.1:7454': { ok: true, planLimit: stale }, 'http://127.0.0.1:7455': { ok: true } };
  const fetchHealth = async (url) => health[url];
  assert.equal(await gatewaysPlanLimit({ lanes, fetchHealth, now }), null);
  const ahead = { window: 'weekly', resetsAt: '2026-12-11T00:00:00.000Z' };
  health['http://127.0.0.1:7455'].planLimit = ahead;
  assert.deepEqual(await gatewaysPlanLimit({ lanes, fetchHealth, now }), ahead);
  const untimed = { window: 'unknown', resetsAt: null };
  health['http://127.0.0.1:7455'].planLimit = untimed;
  assert.deepEqual(await gatewaysPlanLimit({ lanes, fetchHealth, now }), untimed);
  health['http://127.0.0.1:7455'].planLimit = { window: 'five-hour', resetsAt: '2026-12-10T04:10:00.000Z' };
  assert.equal(await gatewaysPlanLimit({ lanes, fetchHealth, now }), null, 'a reset at this very moment is over');
});

// 2026-12-10: a lane release (restart drain, lane switch-off) cleared the node stamp of carries held by the node; the feed skipped them for good.
test('a carry the node holds whose stamp was cleared (leasedTo this node, no pinnedWorker, carryModel set) is pinned again', async () => {
  const w = setup();
  w.write('pending', 't-lost-stamp', { leasedTo: 'grimm', carryModel: 'claude-sonnet-5-5' }, 300);
  const r = await feedLanes(w.deps);
  assert.deepEqual(r.fed.map((f) => f.taskId), ['t-lost-stamp']);
  assert.equal(w.state.pinCalls[0].model, 'claude-sonnet-5-5');
  w.cleanup();
});

test('without a carryModel, or pinned to a lane or another worker, a task leased to this node is still not fed', async () => {
  const w = setup();
  w.write('pending', 't-plain-claim', { leasedTo: 'grimm' });
  w.write('pending', 't-on-a-lane', { leasedTo: 'grimm', pinnedWorker: 'worker-cloud4', carryModel: 'claude-sonnet-5-5' });
  w.write('pending', 't-other-node-carry', { leasedTo: 'other', carryModel: 'claude-sonnet-5-5' });
  w.write('pending', 't-empty-carry', { leasedTo: 'grimm', carryModel: '  ' });
  assert.deepEqual(await feedLanes(w.deps), { fed: [], skipped: [] });
  assert.equal(w.state.pinCalls.length, 0);
  w.cleanup();
});
