'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createServer, normalizeIp, bearer, readPipelineTasks } = require('./node-registry-server.js');
const { registerNode, loadNodes } = require('./node-registry.js');
const { setPause } = require('./worker-switch.js');

const T0 = Date.UTC(2026, 10, 11, 12, 0, 0);

async function start(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-intake-'));
  const env = { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: dir, AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(dir, 'switch'), ...(opts.env || {}) };
  const { token } = registerNode({ id: 'grimm', address: opts.address === undefined ? '127.0.0.1' : opts.address, cores: 4 }, env);
  const sweeps = [];
  const server = createServer({ env, now: () => T0, sweep: opts.sweep || (async () => { sweeps.push(1); }), ...(opts.server || {}) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const post = (body, headers = {}, urlPath = '/heartbeat', method = 'POST') => new Promise((resolve, reject) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : data);
  });
  return { env, server, token, sweeps, port, post, auth: { Authorization: `Bearer ${token}` }, close: () => new Promise((r) => server.close(r)) };
}

test('a valid heartbeat is recorded and answered with ok, globalPause false and the server time', async () => {
  const s = await start();
  try {
    const r = await s.post({ id: 'grimm', state: 'up', load: 0.5, freeRamGb: 11, paused: false }, s.auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true, globalPause: false, serverTime: '2026-11-11T12:00:00.000Z', concurrencyCap: null, skillsSha: null, maxHeldIds: 5000 });
    const rec = loadNodes(s.env).grimm;
    assert.equal(rec.lastSeen, '2026-11-11T12:00:00.000Z');
    assert.equal(rec.freeRamGb, 11);
    assert.equal(s.sweeps.length, 1, 'every heartbeat is followed by a sweep');
  } finally { await s.close(); }
});

test('a missing, malformed or wrong token and an unknown node all get the same 401 and record nothing', async () => {
  const s = await start();
  try {
    const answers = [];
    for (const [body, headers] of [[{ id: 'grimm' }, {}], [{ id: 'grimm' }, { Authorization: 'Bearer nope' }], [{ id: 'grimm' }, { Authorization: s.token }], [{ id: 'ghost' }, s.auth], [{}, s.auth]]) {
      const r = await s.post(body, headers);
      assert.equal(r.status, 401);
      answers.push(JSON.stringify(r.body));
    }
    assert.equal(new Set(answers).size, 1);
    assert.equal(loadNodes(s.env).grimm.lastSeen, null);
    assert.equal(s.sweeps.length, 0);
  } finally { await s.close(); }
});

test('a request from an address other than the registered one is a 403 and records nothing; no registered address means any address', async () => {
  const wrong = await start({ address: '10.9.9.9' });
  try {
    const r = await wrong.post({ id: 'grimm' }, wrong.auth);
    assert.equal(r.status, 403);
    assert.equal(loadNodes(wrong.env).grimm.lastSeen, null);
  } finally { await wrong.close(); }
  const open = await start({ address: '' });
  try {
    assert.equal((await open.post({ id: 'grimm' }, open.auth)).status, 200);
  } finally { await open.close(); }
});

test('bad bodies are 400: not JSON, an array, an oversized body, a bad state, a non-boolean paused', async () => {
  const s = await start();
  try {
    assert.equal((await s.post('not json', s.auth)).status, 400);
    assert.equal((await s.post('[1,2]', s.auth)).status, 400);
    assert.equal((await s.post('null', s.auth)).status, 400);
    const big = await s.post({ id: 'grimm', pad: 'x'.repeat(200000) }, s.auth);
    assert.equal(big.status, 400);
    assert.equal(big.body.error, 'body too large');
    const state = await s.post({ id: 'grimm', state: 'sleeping' }, s.auth);
    assert.equal(state.status, 400);
    assert.match(state.body.error, /state must be one of/);
    assert.equal((await s.post({ id: 'grimm', paused: 'yes' }, s.auth)).status, 400);
    assert.equal(loadNodes(s.env).grimm.lastSeen, null);
  } finally { await s.close(); }
});

test('only POST /heartbeat exists: other paths are 404, other methods on it are 405', async () => {
  const s = await start();
  try {
    assert.equal((await s.post({}, s.auth, '/nodes')).status, 404);
    assert.equal((await s.post({}, s.auth, '/')).status, 404);
    assert.equal((await s.post({}, s.auth, '/heartbeat/extra')).status, 404);
    assert.equal((await s.post('', s.auth, '/heartbeat', 'GET')).status, 405);
    assert.equal((await s.post({ id: 'grimm' }, s.auth, '/heartbeat?x=1')).status, 200, 'a query string is ignored');
  } finally { await s.close(); }
});

test('globalPause is true while a global pause set here is active, and false for an expired one or one that came from wok', async () => {
  const s = await start();
  try {
    setPause('global', { source: 'dashboard', ttlMin: 10 }, s.env, T0);
    assert.equal((await s.post({ id: 'grimm' }, s.auth)).body.globalPause, true);
    setPause('global', { source: 'dashboard', ttlMin: 10 }, s.env, T0 - 20 * 60 * 1000);
    assert.equal((await s.post({ id: 'grimm' }, s.auth)).body.globalPause, false, 'expired');
    setPause('global', { source: 'wok', ttlMin: 10 }, s.env, T0);
    assert.equal((await s.post({ id: 'grimm' }, s.auth)).body.globalPause, false, 'a pause that came from wok is not echoed back');
    setPause('node', { source: 'dashboard' }, s.env, T0);
    setPause('global', { source: 'operator' }, s.env, T0);
    assert.equal((await s.post({ id: 'grimm' }, s.auth)).body.globalPause, true);
  } finally { await s.close(); }
});

test('a sweep that throws does not fail the heartbeat', async () => {
  const s = await start({ sweep: async () => { throw new Error('notifier down'); } });
  try {
    const r = await s.post({ id: 'grimm' }, s.auth);
    assert.equal(r.status, 200);
    assert.equal(loadNodes(s.env).grimm.lastSeen, '2026-11-11T12:00:00.000Z');
  } finally { await s.close(); }
});

test('/claim answers idle with task null and a 60 second retry when the queue is empty', async () => {
  const s = await start({ server: { claimNext: () => null } });
  try {
    const r = await s.post({ id: 'grimm' }, s.auth, '/claim');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true, task: null, retryAfterSec: 60, maxHeldIds: 5000 });
  } finally { await s.close(); }
});

test('/claim never calls claimNext for a paused node and answers idle', async () => {
  let calls = 0;
  const s = await start({ server: { claimNext: () => { calls += 1; return { task: { id: 'T1' }, lease: {}, repo: '/repo' }; } } });
  try {
    await s.post({ id: 'grimm', state: 'up', paused: true }, s.auth);
    const r = await s.post({ id: 'grimm' }, s.auth, '/claim');
    assert.deepEqual(r.body, { ok: true, task: null, retryAfterSec: 60, maxHeldIds: 5000 });
    assert.equal(calls, 0);
  } finally { await s.close(); }
});

test('/claim lends to a node paused only by site-traffic (its cloud lanes keep working), and idles a node with a manual or source-less pause', async () => {
  let calls = 0;
  const s = await start({ server: { claimNext: () => { calls += 1; return { task: { id: 'T1' }, lease: { taskId: 'T1' }, repo: '/repo' }; } } });
  try {
    await s.post({ id: 'grimm', state: 'up', paused: true, pauseSource: 'site-traffic' }, s.auth);
    const lent = await s.post({ id: 'grimm' }, s.auth, '/claim');
    assert.deepEqual(lent.body, { ok: true, task: { id: 'T1' }, lease: { taskId: 'T1' }, repo: '/repo', maxHeldIds: 5000 });
    assert.equal(calls, 1);
    for (const hb of [{ paused: true, pauseSource: 'operator' }, { paused: true, pauseSource: 'site-backstop' }, { paused: true }]) {
      await s.post({ id: 'grimm', state: 'up', ...hb }, s.auth);
      const r = await s.post({ id: 'grimm' }, s.auth, '/claim');
      assert.deepEqual(r.body, { ok: true, task: null, retryAfterSec: 60, maxHeldIds: 5000 }, JSON.stringify(hb));
    }
    assert.equal(calls, 1, 'nothing lent under any other pause');
  } finally { await s.close(); }
});

test('/claim with a claimable task answers the task, lease and repo and passes the node id and classes', async () => {
  const seen = [];
  const s = await start({ server: { claimNext: (args) => { seen.push(args); return { task: { id: 'T1' }, lease: { taskId: 'T1' }, repo: '/repo' }; } } });
  try {
    const r = await s.post({ id: 'grimm', classes: ['adhoc'] }, s.auth, '/claim');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true, task: { id: 'T1' }, lease: { taskId: 'T1' }, repo: '/repo', maxHeldIds: 5000 });
    assert.equal(seen[0].nodeId, 'grimm');
    assert.equal(seen[0].claimant, 'grimm');
    assert.deepEqual(seen[0].classes, ['adhoc']);
  } finally { await s.close(); }
});

test('/event answers 503 without recordEvent, 400 on an event outside the six, and calls recordEvent otherwise', async () => {
  const bare = await start();
  try {
    const r = await bare.post({ id: 'grimm', taskId: 'T1', event: 'merged' }, bare.auth, '/event');
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'events unavailable');
  } finally { await bare.close(); }
  const recorded = [];
  const s = await start({ server: { recordEvent: async (e) => { recorded.push(e); } } });
  try {
    assert.equal((await s.post({ id: 'grimm', taskId: 'T1', event: 'exploded' }, s.auth, '/event')).status, 400);
    const ok = await s.post({ id: 'grimm', taskId: 'T1', event: 'merged' }, s.auth, '/event');
    assert.deepEqual(ok.body, { ok: true });
    assert.deepEqual(recorded, [{ id: 'grimm', taskId: 'T1', event: 'merged' }]);
  } finally { await s.close(); }
});

test('/release returns the lease only when this node holds it, and answers 409 when returnLease reports nothing lent', async () => {
  const returned = [];
  let holder = 'grimm';
  let lent = true;
  const s = await start({ server: {
    leaseFor: () => (holder ? { nodeId: holder } : null),
    returnLease: (taskId) => { returned.push(taskId); return lent; },
  } });
  try {
    assert.deepEqual((await s.post({ id: 'grimm', taskId: 'T1' }, s.auth, '/release')).body, { ok: true });
    assert.deepEqual(returned, ['T1']);
    holder = 'someone-else';
    assert.equal((await s.post({ id: 'grimm', taskId: 'T1' }, s.auth, '/release')).status, 409);
    assert.deepEqual(returned, ['T1'], 'a lease held by another node is not returned');
    holder = 'grimm';
    lent = false;
    assert.equal((await s.post({ id: 'grimm', taskId: 'T1' }, s.auth, '/release')).status, 409);
  } finally { await s.close(); }
});

test('normalizeIp strips the IPv4-mapped prefix and bearer reads exactly one token', () => {
  assert.equal(normalizeIp('::ffff:192.168.40.83'), '192.168.40.83');
  assert.equal(normalizeIp('192.168.40.83'), '192.168.40.83');
  assert.equal(normalizeIp(undefined), '');
  assert.equal(bearer('Bearer abc123'), 'abc123');
  for (const bad of ['', 'bearer abc', 'Bearer', 'Bearer a b', 'Basic abc', undefined]) assert.equal(bearer(bad), '', String(bad));
});

test('an idle claim that looked at unusable entries writes one log line with the count and each reason count', async () => {
  const lines = [];
  const s = await start({ server: {
    claimNext: ({ skipped }) => {
      skipped.push({ taskId: 'a', reason: 'past-cloud-pass-cap' }, { taskId: 'b', reason: 'past-cloud-pass-cap' }, { taskId: 'c', reason: 'node-blocked-twice' });
      return null;
    },
    logIdle: (line) => lines.push(line),
  } });
  try {
    const r = await s.post({ id: 'grimm' }, s.auth, '/claim');
    assert.deepEqual(r.body, { ok: true, task: null, retryAfterSec: 60, maxHeldIds: 5000 });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^dispatch idle: looked at 3 entries; skipped: /);
    assert.match(lines[0], /past-cloud-pass-cap=2/);
    assert.match(lines[0], /node-blocked-twice=1/);
  } finally { await s.close(); }
});

// --- FF-9: /claim serves dispatch claims to the nodes the registry is told to serve from the queue; /release gives a dispatch claim back ---

const claimSeen = async (envExtra, node = 'grimm') => {
  const seen = [];
  const s = await start({ env: envExtra, server: { claimNext: (args) => { seen.push(args); return null; } } });
  try { await s.post({ id: node }, s.auth, '/claim'); } finally { await s.close(); }
  return seen[0];
};

test('a listed node\'s claim is called with dispatchQueue true; an unlisted node, an unset list and an empty list change nothing', async () => {
  assert.equal((await claimSeen({ AGENT_MANAGER_NODE_DISPATCH: 'grimm' })).dispatchQueue, true);
  assert.equal((await claimSeen({ AGENT_MANAGER_NODE_DISPATCH: 'other-node' })).dispatchQueue, undefined);
  assert.equal('dispatchQueue' in (await claimSeen({ AGENT_MANAGER_NODE_DISPATCH: 'other-node' })), false);
  assert.equal('dispatchQueue' in (await claimSeen({})), false);
  assert.equal('dispatchQueue' in (await claimSeen({ AGENT_MANAGER_NODE_DISPATCH: ' , ' })), false);
});

test('the list is comma separated, trimmed, and matches the whole node id only', async () => {
  assert.equal((await claimSeen({ AGENT_MANAGER_NODE_DISPATCH: ' other-node , grimm ' })).dispatchQueue, true);
  assert.equal('dispatchQueue' in (await claimSeen({ AGENT_MANAGER_NODE_DISPATCH: 'grimm-2,xgrimm' })), false);
});

test('a dispatch claim answered with a null lease is passed to the node as it is', async () => {
  const s = await start({ env: { AGENT_MANAGER_NODE_DISPATCH: 'grimm' }, server: { claimNext: () => ({ task: { id: 'T1' }, lease: null, repo: { remoteUrl: 'u' } }) } });
  try {
    const r = await s.post({ id: 'grimm' }, s.auth, '/claim');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true, task: { id: 'T1' }, lease: null, repo: { remoteUrl: 'u' }, maxHeldIds: 5000 });
  } finally { await s.close(); }
});

function releaseWorld({ live, leaseRow = null }) {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-release-'));
  fs.mkdirSync(path.join(pipe, 'queue', 'pending'), { recursive: true });
  const rec = path.join(pipe, 'queue', 'pending', 'T1.json');
  fs.writeFileSync(rec, JSON.stringify({ id: 'T1', title: 'T1', leasedTo: 'grimm' }));
  const calls = { live: [], release: [] };
  const server = {
    pipelineDirs: [pipe],
    leaseFor: () => leaseRow,
    hasLiveDispatchClaim: (taskId, node, opts) => { calls.live.push([taskId, node, opts.now]); return typeof live === 'function' ? live(taskId, node) : live; },
    dispatchRelease: (taskId, node) => { calls.release.push([taskId, node]); return 1; },
  };
  return { server, calls, rec };
}

test('/release of a dispatch claim (no lease row) answers 200, gives the entry back and clears the leasedTo stamp', async () => {
  const w = releaseWorld({ live: true });
  const s = await start({ server: w.server });
  try {
    const r = await s.post({ id: 'grimm', taskId: 'T1' }, s.auth, '/release');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true });
    assert.deepEqual(w.calls.release, [['T1', 'grimm']]);
    assert.deepEqual(w.calls.live, [['T1', 'grimm', T0]]);
    assert.equal('leasedTo' in JSON.parse(fs.readFileSync(w.rec, 'utf8')), false);
  } finally { await s.close(); }
});

test('/release with neither a lease nor a live claim stays 409 and gives nothing back', async () => {
  const w = releaseWorld({ live: false });
  const s = await start({ server: w.server });
  try {
    assert.equal((await s.post({ id: 'grimm', taskId: 'T1' }, s.auth, '/release')).status, 409);
    assert.deepEqual(w.calls.release, []);
    assert.equal(JSON.parse(fs.readFileSync(w.rec, 'utf8')).leasedTo, 'grimm');
  } finally { await s.close(); }
});

test('/release by a node that does not hold the claim stays 409', async () => {
  const w = releaseWorld({ live: (taskId, node) => node === 'other' });
  const s = await start({ server: w.server });
  try {
    assert.equal((await s.post({ id: 'grimm', taskId: 'T1' }, s.auth, '/release')).status, 409);
    assert.deepEqual(w.calls.release, []);
  } finally { await s.close(); }
});

test('/release of a task whose lease row names another node stays 409 even when this node has a live claim', async () => {
  const w = releaseWorld({ live: true, leaseRow: { nodeId: 'someone-else' } });
  const s = await start({ server: w.server });
  try {
    assert.equal((await s.post({ id: 'grimm', taskId: 'T1' }, s.auth, '/release')).status, 409);
    assert.deepEqual(w.calls.release, []);
  } finally { await s.close(); }
});

test('/release answers for the node that sent it: the live-claim check and the entry release name that node, not a fixed one', async () => {
  const w = releaseWorld({ live: (taskId, node) => node === 'node-b' });
  const s = await start({ server: w.server });
  try {
    const { token } = registerNode({ id: 'node-b', address: '127.0.0.1', cores: 2 }, s.env);
    const r = await s.post({ id: 'node-b', taskId: 'T1' }, { Authorization: `Bearer ${token}` }, '/release');
    assert.equal(r.status, 200);
    assert.deepEqual(w.calls.release, [['T1', 'node-b']]);
    assert.deepEqual(w.calls.live.map((c) => c[1]), ['node-b']);
  } finally { await s.close(); }
});

// --- a claim request may carry the node's held ids: a body far over a heartbeat's size is read, the list is cleaned and capped ---

async function heldSeen(held) {
  const seen = [];
  const s = await start({ server: { claimNext: (args) => { seen.push(args); return null; } } });
  try {
    const r = await s.post({ id: 'grimm', held }, s.auth, '/claim');
    return { status: r.status, held: seen[0] && seen[0].held };
  } finally { await s.close(); }
}

test('a claim with 600 held ids (about 40 KB) is read and the whole list reaches the claim', async () => {
  const ids = Array.from({ length: 600 }, (_, i) => `adhoc-some-long-task-name-for-a-held-record-number-${i}-1790000000000`);
  const r = await heldSeen(ids);
  assert.equal(r.status, 200);
  assert.deepEqual(r.held, ids);
});

test('the held list is capped at 5000 ids, and non-strings, empty strings and ids over 300 characters are dropped', async () => {
  const many = Array.from({ length: 5100 }, (_, i) => `t${i}`);
  assert.equal((await heldSeen(many)).held.length, 5000);
  assert.deepEqual((await heldSeen([1, null, '', 'x'.repeat(301), 'ok', 'y'.repeat(300)])).held, ['ok', 'y'.repeat(300)]);
  assert.deepEqual((await heldSeen('nope')).held, []);
});

test('the in-flight ids of a claim reach the claim, cleaned; without a list it is empty', async () => {
  const seen = [];
  const s = await start({ server: { claimNext: (args) => { seen.push(args.inflight); return null; } } });
  try {
    for (const inflight of [['t1', 2, '', 'x'.repeat(301)], undefined, 'nope']) {
      assert.equal((await s.post({ id: 'grimm', inflight }, s.auth, '/claim')).status, 200);
    }
    assert.deepEqual(seen, [['t1'], [], []]);
  } finally { await s.close(); }
});

test('a heartbeat body over 128 KB is refused as too large, and a claim body over the claim cap is refused too', async () => {
  const s = await start();
  try {
    const hb = await s.post({ id: 'grimm', pad: 'x'.repeat(140000) }, s.auth, '/heartbeat');
    assert.equal(hb.status, 400);
    assert.equal(hb.body.error, 'body too large');
    const claim = await s.post({ id: 'grimm', pad: 'x'.repeat(1600000) }, s.auth, '/claim');
    assert.equal(claim.status, 400);
    assert.equal(claim.body.error, 'body too large');
  } finally { await s.close(); }
});

// --- FF-2 of 'Dispatch claims never leak': a listed node's claim reconciles its dispatch claims with what it says it has in flight ---

async function reconcileWorld({ env = { AGENT_MANAGER_NODE_DISPATCH: 'grimm' }, node = 'grimm', body, released = ['t-gone', 't-blocked'], throwOnReconcile = false }) {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-reconcile-'));
  fs.mkdirSync(path.join(pipe, 'queue', 'pending'), { recursive: true });
  for (const id of ['t-gone', 't-blocked']) fs.writeFileSync(path.join(pipe, 'queue', 'pending', `${id}.json`), JSON.stringify({ id, title: id, leasedTo: 'grimm' }));
  const calls = { unheld: [], block: [], claim: 0 };
  const server = {
    pipelineDirs: [pipe],
    claimNext: () => { calls.claim += 1; return null; },
    releaseUnheldNodeClaims: (n, inflight, o) => { calls.unheld.push([n, inflight, o.now]); if (throwOnReconcile) throw new Error('lock busy'); return released; },
    applyNodeBlock: (a) => { calls.block.push([a.taskId, a.nodeId, a.reason, a.pipelineDirs]); },
  };
  const s = await start({ env, server });
  try {
    const r = await s.post({ id: node, ...body }, s.auth, '/claim');
    return { r, calls, pipe, stamp: (id) => JSON.parse(fs.readFileSync(path.join(pipe, 'queue', 'pending', `${id}.json`), 'utf8')).leasedTo };
  } finally { await s.close(); }
}

test('a listed node that sends inflight has its other claims released; a blocked one gets the node block, the rest lose the leasedTo stamp', async () => {
  const w = await reconcileWorld({ body: { inflight: ['t-keep'], blocked: ['t-blocked'] } });
  assert.equal(w.r.status, 200);
  assert.deepEqual(w.calls.unheld.map((c) => [c[0], c[1]]), [['grimm', ['t-keep']]]);
  assert.equal(w.calls.unheld[0][2], T0);
  assert.deepEqual(w.calls.block, [['t-blocked', 'grimm', 'blocked on the node', [w.pipe]]]);
  assert.equal(w.stamp('t-gone'), undefined, 'a plain release clears the stamp');
  assert.equal(w.calls.claim, 1, 'the claim itself still runs');
});

test('no inflight key, or a node that is not listed, reconciles nothing', async () => {
  assert.equal((await reconcileWorld({ body: { held: ['x'] } })).calls.unheld.length, 0);
  assert.equal((await reconcileWorld({ body: { inflight: [] }, env: { AGENT_MANAGER_NODE_DISPATCH: 'other-node' } })).calls.unheld.length, 0);
  assert.equal((await reconcileWorld({ body: { inflight: [] }, env: {} })).calls.unheld.length, 0);
  assert.equal((await reconcileWorld({ body: { inflight: 'nope' } })).calls.unheld.length, 0);
});

test('an empty inflight list is a real report: it is passed on as an empty list', async () => {
  const w = await reconcileWorld({ body: { inflight: [] } });
  assert.deepEqual(w.calls.unheld.map((c) => c[1]), [[]]);
});

test('the inflight and blocked lists are cleaned and capped at 200 ids; non-strings, empty strings and ids over 300 characters are dropped', async () => {
  const many = Array.from({ length: 300 }, (_, i) => `t${i}`);
  const w = await reconcileWorld({ body: { inflight: many }, released: [] });
  assert.equal(w.calls.unheld[0][1].length, 200);
  const w2 = await reconcileWorld({ body: { inflight: [1, null, '', 'x'.repeat(301), 'ok', 'y'.repeat(300)] }, released: [] });
  assert.deepEqual(w2.calls.unheld[0][1], ['ok', 'y'.repeat(300)]);
  const w3 = await reconcileWorld({ body: { inflight: [], blocked: [2, '', 't-blocked', 'z'.repeat(301)] } });
  assert.deepEqual(w3.calls.block.map((c) => c[0]), ['t-blocked']);
  const w4 = await reconcileWorld({ body: { inflight: [], blocked: Array.from({ length: 300 }, (_, i) => `b${i}`).concat('t-blocked') } });
  assert.equal(w4.calls.block.length, 0, 'ids past the 200 cap are not read as blocked');
});

test('a failing reconcile never stops the claim', async () => {
  const w = await reconcileWorld({ body: { inflight: [] }, throwOnReconcile: true });
  assert.equal(w.r.status, 200);
  assert.equal(w.calls.claim, 1);
});

test('the heartbeat reply carries the node record\'s concurrencyCap', async () => {
  const s = await start();
  try {
    const nodes = loadNodes(s.env);
    nodes.grimm.concurrencyCap = 3;
    fs.writeFileSync(path.join(s.env.AGENT_MANAGER_NODES_DIR, 'nodes.json'), JSON.stringify(nodes));
    const r = await s.post({ id: 'grimm', state: 'up', escalation: { inFlight: 1, freeLanes: 2 } }, s.auth);
    assert.equal(r.status, 200);
    assert.equal(r.body.concurrencyCap, 3);
    assert.equal(loadNodes(s.env).grimm.escalationFree, 2);
  } finally {
    await s.close();
  }
});

// 2026-12-10: a claim no longer runs the orphan report (it read ~33,000 task files on wok and held each claim ~65 s, past the node's 30 s bound).
test('a /claim runs the settle pass without the orphan report; the report stays on the settle timer', async () => {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-orphans-'));
  fs.mkdirSync(path.join(pipe, 'queue', 'done'), { recursive: true });
  fs.writeFileSync(path.join(pipe, 'queue', 'done', 't-orphan.json'), JSON.stringify({ id: 't-orphan', leasedTo: 'grimm' }));
  const lines = [];
  const log = console.log;
  console.log = (...a) => { lines.push(a.join(' ')); };
  const s = await start({ server: { claimNext: () => null, pipelineDirs: [pipe] } });
  try {
    const r = await s.post({ id: 'grimm' }, s.auth, '/claim');
    assert.equal(r.status, 200);
  } finally {
    console.log = log;
    await s.close();
    fs.rmSync(pipe, { recursive: true, force: true });
  }
  assert.ok(lines.some((l) => /settle: .* via=claim/.test(l)), lines.join('\n'));
  assert.equal(lines.some((l) => /orphan leasedTo/.test(l)), false, lines.join('\n'));
  const src = fs.readFileSync(path.join(__dirname, 'node-registry-server.js'), 'utf8');
  assert.match(src, /if \(via !== 'claim' && !orphanReading\) try \{\n\s+orphanReading = true;\n\s+for \(const o of withoutLiveDispatchClaims\(findOrphanedLeasedTo\(await readPipelineTasks\(pipelineDirs\)/);
});

test('/claim reads a pipeline list given as a function again on every claim, and keeps the last list when the function throws', async () => {
  let dirs = ['/p/a'];
  let broken = false;
  const seen = [];
  const s = await start({ server: { pipelineDirs: () => { if (broken) throw new Error('registry unreadable'); return dirs.slice(); }, claimNext: (args) => { seen.push(args.pipelineDirs.slice()); return null; } } });
  try {
    await s.post({ id: 'grimm' }, s.auth, '/claim');
    dirs = ['/p/a', '/p/b'];
    await s.post({ id: 'grimm' }, s.auth, '/claim');
    broken = true;
    await s.post({ id: 'grimm' }, s.auth, '/claim');
    assert.deepEqual(seen, [['/p/a'], ['/p/a', '/p/b'], ['/p/a', '/p/b']]);
  } finally { await s.close(); }
});

// --- the orphan read of a settle pass: queue folders only, one file at a time, a heartbeat answered between two reads ---

function pipeWith(records) {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-queue-read-'));
  for (const [rel, obj] of records) {
    fs.mkdirSync(path.dirname(path.join(pipe, rel)), { recursive: true });
    fs.writeFileSync(path.join(pipe, rel), JSON.stringify(obj));
  }
  return pipe;
}

test('the orphan read opens only queue records of pending, blocked and drafting lanes, parses the leasedTo ones and keeps id, taskId, leasedTo', async () => {
  const pipe = pipeWith([
    ['queue/pending/p1.json', { id: 'p1', taskId: 'p1', leasedTo: 'grimm', title: 'x' }],
    ['queue/blocked/b1.json', { id: 'b1', taskId: 'b1', leasedTo: 'grimm' }],
    ['queue/drafting/lane-a/d1.json', { id: 'd1', taskId: 'd1', leasedTo: 'grimm' }],
    ['queue/drafting/lane-a/d2.json', { id: 'd2', taskId: 'd2' }],
    ['queue/done/dn.json', { id: 'dn', taskId: 'dn', leasedTo: 'grimm' }],
    ['queue/worklogs/w.json', { id: 'w', taskId: 'w', leasedTo: 'grimm' }],
    ['outside/o.json', { id: 'o', taskId: 'o', leasedTo: 'grimm' }],
  ]);
  const opened = [];
  const readText = (file) => { opened.push(path.relative(pipe, file)); return fs.promises.readFile(file, 'utf8'); };
  try {
    const rows = await readPipelineTasks([pipe], readText);
    assert.deepEqual(rows.map((r) => r.taskId).sort(), ['b1', 'd1', 'p1']);
    assert.deepEqual(rows.find((r) => r.taskId === 'p1'), { id: 'p1', taskId: 'p1', leasedTo: 'grimm' });
    assert.deepEqual(opened.sort(), ['queue/blocked/b1.json', 'queue/drafting/lane-a/d1.json', 'queue/drafting/lane-a/d2.json', 'queue/pending/p1.json']);
  } finally { fs.rmSync(pipe, { recursive: true, force: true }); }
});

test('a heartbeat is answered between two reads of a settle pass over 500 records', async () => {
  const records = Array.from({ length: 500 }, (_, i) => [`queue/pending/r${i}.json`, { id: `r${i}`, taskId: `r${i}`, leasedTo: 'grimm' }]);
  const pipe = pipeWith(records);
  const s = await start();
  let reads = 0;
  let answer = null;
  const readText = async (file) => {
    reads += 1;
    if (reads === 250) { const r = await s.post({ id: 'grimm', state: 'up' }, s.auth); answer = { status: r.status, readsWhenAnswered: reads }; }
    return fs.promises.readFile(file, 'utf8');
  };
  try {
    const rows = await readPipelineTasks([pipe], readText);
    assert.deepEqual(answer, { status: 200, readsWhenAnswered: 250 });
    assert.equal(rows.length, 500);
    assert.equal(reads, 500);
  } finally { await s.close(); fs.rmSync(pipe, { recursive: true, force: true }); }
});

test('an unreadable record is logged with its path and the other records are still reported', async () => {
  const pipe = pipeWith([
    ['queue/pending/p1.json', { id: 'p1', taskId: 'p1', leasedTo: 'grimm' }],
    ['queue/pending/p2.json', { id: 'p2', taskId: 'p2', leasedTo: 'grimm' }],
  ]);
  const readText = (file) => { if (file.endsWith('p1.json')) return Promise.reject(new Error('EIO')); return fs.promises.readFile(file, 'utf8'); };
  const errs = [];
  const err = console.error;
  console.error = (...a) => { errs.push(a.join(' ')); };
  try {
    const rows = await readPipelineTasks([pipe], readText);
    assert.deepEqual(rows.map((r) => r.taskId), ['p2']);
    assert.ok(errs.some((l) => l.includes('settle: cannot read') && l.includes('p1.json')), errs.join('\n'));
  } finally { console.error = err; fs.rmSync(pipe, { recursive: true, force: true }); }
});

// A node on the dispatch queue: the settle pass is held open by the gate; passes counts how many were started.
async function startHeldPass() {
  const held = { release: null, passes: 0, claims: 0 };
  const gate = new Promise((r) => { held.release = r; });
  const s = await start({
    env: { AGENT_MANAGER_NODE_DISPATCH: 'grimm' },
    server: {
      settleExpired: async () => { held.passes += 1; await gate; return { merged: [], renewed: [], released: [], blocked: [], failed: [] }; },
      claimNext: () => { held.claims += 1; return null; },
    },
  });
  return { s, held };
}

test('a dispatch-queue claim is answered while the settle pass is still running', async () => {
  const { s, held } = await startHeldPass();
  try {
    const r = await s.post({ id: 'grimm' }, s.auth, '/claim');
    assert.equal(r.status, 200);
    assert.equal(held.claims, 1);
    assert.equal(held.passes, 1, 'the pass was started by the claim');
    const state = await Promise.race([s.server.settleIdle().then(() => 'idle'), new Promise((res) => setTimeout(() => res('running'), 50))]);
    assert.equal(state, 'running', 'the answer did not wait for the pass');
  } finally { held.release(); await s.server.settleIdle(); await s.close(); }
});

test('two dispatch-queue claims during a running settle pass start exactly one more pass', async () => {
  const { s, held } = await startHeldPass();
  try {
    for (let i = 0; i < 3; i += 1) await s.post({ id: 'grimm' }, s.auth, '/claim');
    assert.equal(held.claims, 3, 'every claim was answered');
    assert.equal(held.passes, 1, 'no second pass while the first runs');
    held.release();
    await s.server.settleIdle();
    assert.equal(held.passes, 2, 'both later claims share one more pass');
  } finally { held.release(); await s.server.settleIdle(); await s.close(); }
});

test('a claim whose connection is already closed lends nothing', async () => {
  const claims = [];
  let refreshes = 0;
  let serverSide = null;
  const s = await start({ server: {
    // pipelineDirs is called at the start of every claim: on the first claim the server's side of its connection is already closed
    pipelineDirs: () => { refreshes += 1; if (refreshes === 2 && serverSide) serverSide.destroy(); return []; },
    claimNext: (args) => { claims.push(args); return null; },
  } });
  s.server.on('connection', (sk) => { serverSide = sk; });
  try {
    const req = http.request({ host: '127.0.0.1', port: s.port, path: '/claim', method: 'POST', headers: { 'Content-Type': 'application/json', ...s.auth } });
    req.on('error', () => {});
    req.end(JSON.stringify({ id: 'grimm' }));
    await new Promise((r) => setTimeout(r, 200));   // the request reached the server and its connection is closed by then
    assert.equal(claims.length, 0, 'claim was not called for a client that is gone');
    const again = await s.post({ id: 'grimm' }, s.auth, '/claim');
    assert.equal(again.status, 200);
    assert.equal(claims.length, 1, 'a later claim from the same node is served');
  } finally { await s.close(); }
});

test('a dispatch-node heartbeat writes the real blockedReason and carried fields from blockedDetails', async () => {
  const blocked = [];
  const s = await start({
    env: { AGENT_MANAGER_NODE_DISPATCH: 'grimm' },
    server: {
      releaseUnheldNodeClaims: () => ['t1', 't2'],
      applyNodeBlock: (args) => { blocked.push(args); return []; },
      claimNext: () => null,
      recordEvent: () => {},
      leaseFor: () => ({ taskId: 't', nodeId: 'grimm' }),
      returnLease: () => true,
    },
  });
  try {
    const r = await s.post({
      id: 'grimm',
      state: 'up',
      load: 0,
      freeRamGb: 8,
      paused: false,
      inFlight: ['t3'],
      blocked: ['t1', 't2'],
      blockedDetails: [
        { id: 't1', blockedReason: 'waiting on model', priorPartialDiff: 'diff-abc', agenticContinuationNote: 'note1', agenticContinuationCount: 2, isAgenticContinuation: true },
        { id: 't99', blockedReason: 'ignored', priorPartialDiff: 'diff-x' },
      ],
    }, s.auth);
    assert.equal(r.status, 200);
    assert.deepEqual(blocked, [
      { pipelineDirs: [], taskId: 't1', nodeId: 'grimm', reason: 'waiting on model', detail: { priorPartialDiff: 'diff-abc', agenticContinuationNote: 'note1', agenticContinuationCount: 2, isAgenticContinuation: true } },
      { pipelineDirs: [], taskId: 't2', nodeId: 'grimm', reason: 'blocked on the node' },
    ]);
  } finally { await s.close(); }
});

test('a dispatch-node heartbeat falls back to the fixed reason when blockedDetails is absent', async () => {
  const blocked = [];
  const s = await start({
    env: { AGENT_MANAGER_NODE_DISPATCH: 'grimm' },
    server: {
      releaseUnheldNodeClaims: () => ['t1'],
      applyNodeBlock: (args) => { blocked.push(args); return []; },
      claimNext: () => null,
      recordEvent: () => {},
      leaseFor: () => ({ taskId: 't', nodeId: 'grimm' }),
      returnLease: () => true,
    },
  });
  try {
    const r = await s.post({
      id: 'grimm',
      state: 'up',
      load: 0,
      freeRamGb: 8,
      paused: false,
      inFlight: ['t3'],
      blocked: ['t1'],
    }, s.auth);
    assert.equal(r.status, 200);
    assert.deepEqual(blocked, [
      { pipelineDirs: [], taskId: 't1', nodeId: 'grimm', reason: 'blocked on the node' },
    ]);
  } finally { await s.close(); }
});

test('a dispatch-node claim writes the real blockedReason and carried fields from blockedDetails', async () => {
  const blocked = [];
  const s = await start({
    env: { AGENT_MANAGER_NODE_DISPATCH: 'grimm' },
    server: {
      releaseUnheldNodeClaims: () => ['t1'],
      applyNodeBlock: (args) => { blocked.push(args); return []; },
      claimNext: () => ({ task: { id: 't2' }, lease: { taskId: 't2', nodeId: 'grimm' }, repo: { root: '/pipes/a', remoteUrl: 'git@example.test:x/y.git' } }),
      recordEvent: () => {},
      leaseFor: () => ({ taskId: 't', nodeId: 'grimm' }),
      returnLease: () => true,
    },
  });
  try {
    const r = await s.post({
      id: 'grimm',
      task: 't2',
      inflight: ['t3'],
      blocked: ['t1'],
      blockedDetails: [
        { id: 't1', blockedReason: 'waiting on reviewer', priorPartialDiff: 'diff-xyz', agenticContinuationNote: 'note2', agenticContinuationCount: 1, isAgenticContinuation: false },
      ],
    }, s.auth);
    assert.equal(r.status, 200);
    assert.deepEqual(blocked, [
      { pipelineDirs: [], taskId: 't1', nodeId: 'grimm', reason: 'waiting on reviewer', detail: { priorPartialDiff: 'diff-xyz', agenticContinuationNote: 'note2', agenticContinuationCount: 1, isAgenticContinuation: false } },
    ]);
  } finally { await s.close(); }
});

test('a dispatch-node claim falls back to the fixed reason when blockedDetails is absent', async () => {
  const blocked = [];
  const s = await start({
    env: { AGENT_MANAGER_NODE_DISPATCH: 'grimm' },
    server: {
      releaseUnheldNodeClaims: () => ['t1'],
      applyNodeBlock: (args) => { blocked.push(args); return []; },
      claimNext: () => ({ task: { id: 't2' }, lease: { taskId: 't2', nodeId: 'grimm' }, repo: { root: '/pipes/a', remoteUrl: 'git@example.test:x/y.git' } }),
      recordEvent: () => {},
      leaseFor: () => ({ taskId: 't', nodeId: 'grimm' }),
      returnLease: () => true,
    },
  });
  try {
    const r = await s.post({
      id: 'grimm',
      task: 't2',
      inflight: ['t3'],
      blocked: ['t1'],
    }, s.auth);
    assert.equal(r.status, 200);
    assert.deepEqual(blocked, [
      { pipelineDirs: [], taskId: 't1', nodeId: 'grimm', reason: 'blocked on the node' },
    ]);
  } finally { await s.close(); }
});

test('a heartbeat reporting pullState gave-up stores pullSince and pullReason on the record', async () => {
  const s = await start();
  try {
    const r = await s.post({ id: 'grimm', state: 'up', pullState: 'gave-up', pullSince: '2026-12-01T00:00:00.000Z', pullReason: 'ECONNREFUSED: connect' }, s.auth);
    assert.equal(r.status, 200);
    const rec = loadNodes(s.env).grimm;
    assert.equal(rec.pullState, 'gave-up');
    assert.equal(rec.pullSince, '2026-12-01T00:00:00.000Z');
    assert.equal(rec.pullReason, 'ECONNREFUSED: connect');
  } finally { await s.close(); }
});

test('a heartbeat without pull state leaves the previous pull fields untouched', async () => {
  const s = await start();
  try {
    await s.post({ id: 'grimm', state: 'up', pullState: 'ok', pullSince: '2026-12-01T00:00:00.000Z', pullReason: null }, s.auth);
    const r = await s.post({ id: 'grimm', state: 'up' }, s.auth);
    assert.equal(r.status, 200);
    const rec = loadNodes(s.env).grimm;
    assert.equal(rec.pullState, 'ok');
    assert.equal(rec.pullSince, '2026-12-01T00:00:00.000Z');
    assert.equal(rec.pullReason, null, 'null pullReason is kept');
  } finally { await s.close(); }
});
