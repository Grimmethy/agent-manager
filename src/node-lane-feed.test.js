'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { feedLanes, LOG_FILE } = require('./node-lane-feed');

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
  const state = { off: new Set([...lanes, 'worker-3090']), pins: new Set(), pinCalls: [], settles: 0, refuse: new Set() };
  const deps = {
    env: { AGENT_MANAGER_NODE_ID: 'grimm' },
    pipelineDir: pipe,
    now: () => Date.parse('2026-12-03T10:00:00Z'),
    settle: () => { state.settles += 1; },
    lanes: () => [...lanes.map((id) => ({ id, provider: 'cloud' })), { id: 'worker-3090', provider: 'ollama' }],
    isOff: (id) => state.off.has(id),
    readPin: (id) => (state.pins.has(id) ? { laneId: id } : null),
    pin: (taskId, laneId, o) => {
      state.pinCalls.push({ taskId, laneId, queueDir: o.queueDir });
      if (state.refuse.has(taskId)) throw new Error(`'${taskId}' is refused`);
      state.pins.add(laneId);
      state.off.delete(laneId);
    },
  };
  return { root, pipe, write, stamped, state, deps, log: () => { try { return fs.readFileSync(path.join(pipe, 'instances', LOG_FILE), 'utf8'); } catch (e) { return ''; } }, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('two free lanes and three stamped tasks feed the two oldest; settle ran first', () => {
  const w = setup();
  w.stamped('pending', 't-new', 10);
  w.stamped('pending', 't-oldest', 300);
  w.stamped('adhoc', 't-middle', 100);
  const r = feedLanes(w.deps);
  assert.deepEqual(r.fed, [{ taskId: 't-oldest', laneId: 'worker-cloud' }, { taskId: 't-middle', laneId: 'worker-cloud4' }]);
  assert.equal(w.state.settles, 1);
  assert.equal(w.state.pinCalls[0].queueDir, path.join(w.pipe, 'queue'));
  assert.match(w.log(), /pinned t-oldest -> worker-cloud\n.*pinned t-middle -> worker-cloud4\n/s);
  w.cleanup();
});

test('a lane that is on or already pinned, and a lane that is not a cloud lane, is never fed', () => {
  const w = setup();
  w.state.off.delete('worker-cloud');
  w.state.pins.add('worker-cloud4');
  w.stamped('pending', 't1');
  assert.deepEqual(feedLanes(w.deps).fed, []);
  assert.equal(w.state.pinCalls.length, 0);
  w.cleanup();
});

test('a task that is unstamped, stamped for another node, or leased to another node is never pinned', () => {
  const w = setup();
  w.write('pending', 't-plain', {});
  w.write('pending', 't-other-stamp', { leasedTo: 'grimm', pinnedWorker: 'other' });
  w.write('pending', 't-other-lease', { leasedTo: 'other', pinnedWorker: 'grimm' });
  w.write('pending', 't-stamp-only', { pinnedWorker: 'grimm' });
  fs.writeFileSync(path.join(w.pipe, 'queue', 'pending', 'broken.json'), '{nope');
  assert.deepEqual(feedLanes(w.deps), { fed: [], skipped: [] });
  assert.equal(w.state.pinCalls.length, 0);
  w.cleanup();
});

test('a refused pin skips that task, drops that lane for this call, and the next task takes the next lane', () => {
  const w = setup();
  w.stamped('pending', 't-bad', 300);
  w.stamped('pending', 't-good', 100);
  w.state.refuse.add('t-bad');
  const r = feedLanes(w.deps);
  assert.deepEqual(r.fed, [{ taskId: 't-good', laneId: 'worker-cloud4' }]);
  assert.deepEqual(r.skipped, [{ taskId: 't-bad', laneId: 'worker-cloud', reason: "'t-bad' is refused" }]);
  assert.match(w.log(), /skipped t-bad \(lane worker-cloud dropped for this call\): 't-bad' is refused/);
  w.cleanup();
});

test('no node id or no pipeline dir does nothing, not even a settle', () => {
  const w = setup();
  w.stamped('pending', 't1');
  assert.deepEqual(feedLanes({ ...w.deps, env: {} }), { fed: [], skipped: [] });
  assert.deepEqual(feedLanes({ ...w.deps, pipelineDir: undefined }), { fed: [], skipped: [] });
  assert.equal(w.state.settles, 0);
  w.cleanup();
});

test('an exception (settle throws) is returned as a skipped entry and audited, never thrown', () => {
  const w = setup();
  w.stamped('pending', 't1');
  const r = feedLanes({ ...w.deps, settle: () => { throw new Error('settle exploded'); } });
  assert.deepEqual(r.fed, []);
  assert.equal(r.skipped[0].reason, 'settle exploded');
  assert.match(w.log(), /error: settle exploded/);
  w.cleanup();
});

test('the source never switches a lane on itself, has no timer, and writes nothing but its audit line', () => {
  const src = fs.readFileSync(path.join(__dirname, 'node-lane-feed.js'), 'utf8');
  assert.doesNotMatch(src, /setDisabled|setInterval|setTimeout\(|child_process|unlinkSync|renameSync|--force/);
});
