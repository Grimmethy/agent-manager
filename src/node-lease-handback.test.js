'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { handBackStranded } = require('./node-lease-handback');

const NOW = Date.parse('2026-12-03T12:00:00Z');

function setup(over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-handback-'));
  const pipe = path.join(root, 'pipe');
  const tokenFile = path.join(root, 'token');
  fs.writeFileSync(tokenFile, 'secret-token\n');
  const write = (lane, id, fields = {}) => {
    const dir = path.join(pipe, 'queue', 'drafting', lane);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, leasedTo: 'grimm', ...fields }));
  };
  const posts = [];
  const state = { off: new Set(over.off || ['worker-cloud']), working: new Set(over.working || []), answer: over.answer || { status: 200 }, throws: over.throws || false };
  const deps = {
    env: { AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_CLAIM_URL: 'http://wok:7471/claim', AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile },
    pipelineDir: pipe,
    now: () => NOW,
    isOff: (id) => state.off.has(id),
    laneWorking: (id) => state.working.has(id),
    post: async (url, headers, body) => {
      posts.push({ url, headers, body: JSON.parse(body) });
      if (state.throws) throw new Error('ECONNREFUSED');
      return typeof state.answer === 'function' ? state.answer(JSON.parse(body)) : state.answer;
    },
  };
  const listing = (d) => { try { return fs.readdirSync(d).sort(); } catch (e) { return []; } };
  return {
    root, pipe, write, posts, state, deps, listing,
    drafting: (lane) => listing(path.join(pipe, 'queue', 'drafting', lane)),
    held: () => listing(path.join(pipe, 'held', 'lease-handback')),
    log: () => { try { return fs.readFileSync(path.join(pipe, 'instances', 'lease-handback.log'), 'utf8'); } catch (e) { return ''; } },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('a record leased to this node in the drafting folder of an off, not working lane is released, then moved aside, with an audit line', async () => {
  const w = setup();
  w.write('worker-cloud', 't1');
  const r = await handBackStranded(w.deps);
  assert.deepEqual(r.released, [{ taskId: 't1', laneId: 'worker-cloud', status: 200 }]);
  assert.equal(w.posts.length, 1);
  assert.equal(w.posts[0].url, 'http://wok:7471/release');
  assert.deepEqual(w.posts[0].body, { id: 'grimm', taskId: 't1' });
  assert.equal(w.posts[0].headers.Authorization, 'Bearer secret-token');
  assert.deepEqual(w.drafting('worker-cloud'), []);
  assert.deepEqual(w.held(), ['2026-12-03T12-00-00-000Z-t1.json']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.pipe, 'held', 'lease-handback', w.held()[0]), 'utf8')).id, 't1');
  assert.match(w.log(), /handed back t1 \(lane worker-cloud off\): HTTP 200, record moved to held\/lease-handback\//);
  w.cleanup();
});

test('without a claim url the heartbeat url of the same registry is used', async () => {
  const w = setup();
  w.write('worker-cloud', 't1');
  const env = { AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_NODE_URL: 'http://wok:7471/heartbeat', AGENT_MANAGER_NODE_TOKEN_FILE: w.deps.env.AGENT_MANAGER_NODE_TOKEN_FILE };
  await handBackStranded({ ...w.deps, env });
  assert.equal(w.posts[0].url, 'http://wok:7471/release');
  w.cleanup();
});

test('HTTP 409 (the lease is not this node\'s any more) also hands the record back', async () => {
  const w = setup({ answer: { status: 409 } });
  w.write('worker-cloud', 't1');
  assert.equal((await handBackStranded(w.deps)).released[0].status, 409);
  assert.deepEqual(w.drafting('worker-cloud'), []);
  w.cleanup();
});

test('any other answer or no answer keeps the record where it is and audits why', async () => {
  for (const over of [{ answer: { status: 500 } }, { answer: { status: 401 } }, { throws: true }]) {
    const w = setup(over);
    w.write('worker-cloud', 't1');
    const r = await handBackStranded(w.deps);
    assert.deepEqual(r.released, []);
    assert.equal(r.skipped.length, 1);
    assert.deepEqual(w.drafting('worker-cloud'), ['t1.json']);
    assert.deepEqual(w.held(), []);
    assert.match(w.log(), /kept t1 \(lane worker-cloud\): /);
    w.cleanup();
  }
});

test('a lane that is on, or working, is never touched, and neither is a record leased to another node or to none', async () => {
  const w = setup({ off: ['worker-cloud', 'worker-cloud4', 'worker-cloud5'], working: ['worker-cloud4'] });
  w.write('worker-cloud', 't-other-node', { leasedTo: 'other' });
  w.write('worker-cloud', 't-no-lease', { leasedTo: undefined });
  w.write('worker-cloud4', 't-working');
  w.write('worker-cloud6', 't-on');
  fs.writeFileSync(path.join(w.pipe, 'queue', 'drafting', 'worker-cloud', 'broken.json'), '{nope');
  const r = await handBackStranded(w.deps);
  assert.deepEqual(r, { released: [], skipped: [] });
  assert.equal(w.posts.length, 0);
  assert.deepEqual(w.drafting('worker-cloud4'), ['t-working.json']);
  assert.deepEqual(w.drafting('worker-cloud6'), ['t-on.json']);
  w.cleanup();
});

test('by default a lane counts as working only when its heartbeat says working AND the pid is alive: a stale heartbeat of a dead process does not protect its drafts', async () => {
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  for (const [pid, handedBack] of [[dead, true], [process.pid, false], [1, false]]) { // pid 1 exists and is not ours to signal (EPERM) unless we are root: alive either way
    const w = setup();
    delete w.deps.laneWorking;
    w.write('worker-cloud', 't1');
    fs.mkdirSync(path.join(w.pipe, 'instances'), { recursive: true });
    fs.writeFileSync(path.join(w.pipe, 'instances', 'worker-cloud.json'), JSON.stringify({ status: 'working', pid: String(pid) }));
    const r = await handBackStranded(w.deps);
    assert.equal(r.released.length, handedBack ? 1 : 0, `pid ${pid}`);
    w.cleanup();
  }
  const w = setup();
  delete w.deps.laneWorking;
  w.write('worker-cloud', 't1');
  assert.equal((await handBackStranded(w.deps)).released.length, 1, 'no heartbeat file: not working');
  w.cleanup();
});

test('adhoc and pending records are never handed back by this step', async () => {
  const w = setup();
  for (const f of ['adhoc', 'pending']) {
    fs.mkdirSync(path.join(w.pipe, 'queue', f), { recursive: true });
    fs.writeFileSync(path.join(w.pipe, 'queue', f, 'x.json'), JSON.stringify({ id: 'x', leasedTo: 'grimm' }));
  }
  assert.deepEqual(await handBackStranded(w.deps), { released: [], skipped: [] });
  assert.equal(w.posts.length, 0);
  w.cleanup();
});

test('missing settings do nothing: no node id, no pipeline dir, no registry url, a url that does not end in /claim or /heartbeat, no token file', async () => {
  const w = setup();
  w.write('worker-cloud', 't1');
  for (const env of [{ ...w.deps.env, AGENT_MANAGER_NODE_ID: '' }, { ...w.deps.env, AGENT_MANAGER_CLAIM_URL: '' }, { ...w.deps.env, AGENT_MANAGER_CLAIM_URL: 'http://wok:7471/other' }, { ...w.deps.env, AGENT_MANAGER_NODE_TOKEN_FILE: '' }]) {
    assert.deepEqual(await handBackStranded({ ...w.deps, env }), { released: [], skipped: [] });
  }
  assert.deepEqual(await handBackStranded({ ...w.deps, pipelineDir: undefined }), { released: [], skipped: [] });
  assert.equal(w.posts.length, 0);
  assert.deepEqual(w.drafting('worker-cloud'), ['t1.json']);
  w.cleanup();
});

test('an unreadable token file is audited, not thrown, and nothing is released', async () => {
  const w = setup();
  w.write('worker-cloud', 't1');
  const r = await handBackStranded({ ...w.deps, env: { ...w.deps.env, AGENT_MANAGER_NODE_TOKEN_FILE: path.join(w.root, 'missing') } });
  assert.deepEqual(r.released, []);
  assert.match(r.skipped[0].reason, /ENOENT/);
  assert.match(w.log(), /error: /);
  w.cleanup();
});

test('one record failing does not stop the next', async () => {
  const w = setup({ answer: (b) => (b.taskId === 'a' ? { status: 500 } : { status: 200 }) });
  w.write('worker-cloud', 'a');
  w.write('worker-cloud', 'b');
  const r = await handBackStranded(w.deps);
  assert.deepEqual(r.released.map((x) => x.taskId), ['b']);
  assert.deepEqual(w.drafting('worker-cloud'), ['a.json']);
  w.cleanup();
});

test('the source deletes nothing, switches no lane, and has no timer', () => {
  const src = fs.readFileSync(path.join(__dirname, 'node-lease-handback.js'), 'utf8');
  assert.doesNotMatch(src, /unlinkSync|rmSync|setDisabled|setInterval|setTimeout\(|child_process/);
});
