'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pullOnce, pullTaskOnce, makeState, startDaemon, stateFileFrom, writePullState } = require('./node-pull.js');

// The documented values, written out so a changed constant in node-pull.js fails the tests: 30 s backoff doubling, 2 s debounce.
const BACKOFF_FIRST_MS = 30000;
const DEBOUNCE_MS = 2000;

const NODE_ID = 'grimm';
const TOKEN = 'pull-test-token';

// A claim server on 127.0.0.1 whose answers are scripted: each request takes the next scripted answer (the last one repeats).
async function claimServer(t, answers) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      requests.push({ url: req.url, method: req.method, auth: req.headers.authorization, body: data ? JSON.parse(data) : null });
      const answer = answers[Math.min(requests.length - 1, answers.length - 1)];
      const reply = () => {
        res.statusCode = answer.status || 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
      };
      if (answer.delayMs) setTimeout(reply, answer.delayMs); else reply();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((done) => server.close(done)));
  // Built by concatenation: a '/' right after a template substitution confuses the repo's size-ratchet tokenizer (it reads it as a regex start).
  const port = server.address().port;
  return { url: 'http://127.0.0.1:' + port + '/claim', requests };
}

function setup(t, extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pipelineDir = path.join(root, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });
  const tokenFile = path.join(root, 'node-token');
  fs.writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  const env = {
    HOME: root, AGENT_MANAGER_NODE_ID: NODE_ID, AGENT_MANAGER_PIPELINE_DIR: pipelineDir,
    AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile, ...extraEnv,
  };
  return { root, pipelineDir, env };
}

const noLog = () => {};

function clock(start = 1_000_000) {
  const c = { t: start, now: () => c.t, advance: (ms) => { c.t += ms; } };
  return c;
}

// A fake timer set: setTimeout stores the callback, fire() runs the one that is armed.
function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimeout: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
    clearTimeout: (timer) => { if (timer) timer.cleared = true; },
    live: () => timers.filter((x) => !x.cleared && !x.fired),
    fireLast() {
      const live = this.live();
      const timer = live[live.length - 1];
      assert.ok(timer, 'a timer is armed');
      timer.fired = true;
      timer.fn();
    },
  };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle() { for (let i = 0; i < 20; i += 1) await tick(); }
// Waits until the fake claim server has seen n requests (real loopback sockets need more than a few event-loop turns).
async function waitForRequests(server, n) {
  const deadline = Date.now() + 3000;
  while (server.requests.length < n && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  await settle();
}

test('a pull posts {id, classes} with the bearer token and writes the task into queue/adhoc stamped leasedTo the node id', async (t) => {
  const { pipelineDir, env } = setup(t);
  const server = await claimServer(t, [{ body: { ok: true, task: { id: 't-one', title: 'x' }, lease: { taskId: 't-one', nodeId: NODE_ID }, repo: { remoteUrl: 'https://example.invalid/r.git', root: '/never/used' } } }]);
  const ensured = [];
  const out = await pullOnce({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url },
    deps: { classes: ['adhoc'], ensureRepo: async (info) => { ensured.push(info); }, log: noLog },
  });
  assert.equal(out.task.id, 't-one');
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].method, 'POST');
  assert.equal(server.requests[0].auth, `Bearer ${TOKEN}`);
  assert.deepEqual(server.requests[0].body, { id: NODE_ID, classes: ['adhoc'] });
  assert.deepEqual(ensured, [{ remoteUrl: 'https://example.invalid/r.git' }]);
  const written = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'adhoc', 't-one.json'), 'utf8'));
  assert.equal(written.leasedTo, NODE_ID);
  assert.equal(written.id, 't-one');
});

test('a task already queued is not overwritten and counts as an error', async (t) => {
  const { pipelineDir, env } = setup(t);
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'adhoc', 't-dup.json'), JSON.stringify({ id: 't-dup', keep: true }));
  const server = await claimServer(t, [{ body: { ok: true, task: { id: 't-dup' }, repo: { remoteUrl: 'https://example.invalid/r.git' } } }]);
  const out = await pullOnce({ env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url }, deps: { ensureRepo: async () => {}, log: noLog } });
  assert.match(out.error, /already queued/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'adhoc', 't-dup.json'), 'utf8')).keep, true);
});

test('errors back off 30 s then 60 s and a success resets the backoff', async (t) => {
  const { env } = setup(t);
  const c = clock();
  const server = await claimServer(t, [{ status: 500, body: {} }, { status: 500, body: {} }, { body: { ok: true, task: null, retryAfterSec: 5 } }, { status: 500, body: {} }]);
  const state = makeState();
  const deps = { now: c.now, log: noLog, ensureRepo: async () => {} };
  const e = { ...env, AGENT_MANAGER_CLAIM_URL: server.url };
  const first = await pullOnce({ env: e, deps, state });
  assert.equal(first.nextAllowedAt - c.now(), BACKOFF_FIRST_MS);
  const second = await pullOnce({ env: e, deps, state });
  assert.equal(second.nextAllowedAt - c.now(), BACKOFF_FIRST_MS * 2);
  const ok = await pullOnce({ env: e, deps, state });
  assert.equal(ok.task, null);
  assert.equal(state.backoffMs, 0);
  const again = await pullOnce({ env: e, deps, state });
  assert.equal(again.nextAllowedAt - c.now(), BACKOFF_FIRST_MS, 'after a success the next error starts at 30 s again');
});

test('network errors (nothing listening) back off too', async (t) => {
  const { env } = setup(t, { AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim' });
  const c = clock();
  const state = makeState();
  const out = await pullOnce({ env, deps: { now: c.now, log: noLog }, state });
  assert.ok(out.error);
  assert.equal(out.nextAllowedAt - c.now(), BACKOFF_FIRST_MS);
});

test('pullOnce never throws: missing settings, unreadable token, bad JSON, a failing ensureRepo and a throwing fetch all return {error}', async (t) => {
  const { env } = setup(t);
  const base = { ...env, AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim' };
  const deps = { log: noLog, ensureRepo: async () => {} };
  for (const missing of ['AGENT_MANAGER_CLAIM_URL', 'AGENT_MANAGER_PIPELINE_DIR', 'AGENT_MANAGER_NODE_ID']) {
    const e = { ...base }; delete e[missing];
    const out = await pullOnce({ env: e, deps });
    assert.ok(out.error, missing);
  }
  assert.ok((await pullOnce({ env: { ...base, AGENT_MANAGER_NODE_TOKEN_FILE: '/nonexistent/token' }, deps })).error);
  assert.ok((await pullOnce({ env: base, deps: { ...deps, fetch: async () => { throw new Error('boom'); } } })).error);
  assert.ok((await pullOnce({ env: base, deps: { ...deps, fetch: async () => ({ ok: true, json: async () => { throw new Error('bad json'); } }) } })).error);
  assert.ok((await pullOnce({ env: base, deps: { ...deps, fetch: async () => ({ ok: true, json: async () => ({ ok: true, task: { id: 'x' }, repo: { remoteUrl: 'u' } }) }), ensureRepo: async () => { throw new Error('clone failed'); } } })).error);
  assert.ok((await pullOnce({ env: base, deps: { ...deps, fetch: async () => ({ ok: true, json: async () => ({ ok: true, task: { id: 'x' } }) }) } })).error, 'no repo.remoteUrl');
});

test('no request before retryAfterSec expires and one after', async (t) => {
  const { env } = setup(t);
  const c = clock();
  const timers = fakeTimers();
  const server = await claimServer(t, [{ body: { ok: true, task: null, retryAfterSec: 60 } }]);
  const daemon = startDaemon({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url },
    deps: { now: c.now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, watch: () => ({ close() {}, on() {} }), log: noLog },
  });
  t.after(() => daemon.stop());
  await waitForRequests(server, 1);
  assert.equal(server.requests.length, 1, 'one pull at start');
  daemon.trigger();
  c.advance(59_000);
  daemon.trigger();
  await settle();
  assert.equal(server.requests.length, 1, 'still inside retryAfterSec');
  c.advance(1_000);
  daemon.trigger();
  await waitForRequests(server, 2);
  assert.equal(server.requests.length, 2, 'one request once retryAfterSec has passed');
});

test('the retry timer is armed for the remaining wait and fires one more pull', async (t) => {
  const { env } = setup(t);
  const c = clock();
  const timers = fakeTimers();
  const server = await claimServer(t, [{ body: { ok: true, task: null, retryAfterSec: 30 } }]);
  const daemon = startDaemon({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url },
    deps: { now: c.now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, watch: () => ({ close() {}, on() {} }), log: noLog },
  });
  t.after(() => daemon.stop());
  await waitForRequests(server, 1);
  const armed = timers.live();
  assert.equal(armed.length, 1);
  assert.equal(armed[0].ms, 30_000);
  c.advance(30_000);
  timers.fireLast();
  await waitForRequests(server, 2);
  assert.equal(server.requests.length, 2);
});

test('no request while the worker is busy or the pause is set, one pull per idle worker when it frees up', async (t) => {
  const { env } = setup(t);
  const c = clock();
  const timers = fakeTimers();
  const server = await claimServer(t, [{ body: { ok: true, task: null, retryAfterSec: 0 } }]);
  let paused = true;
  let free = true;
  const daemon = startDaemon({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url },
    deps: {
      now: c.now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, watch: () => ({ close() {}, on() {} }), log: noLog,
      isPaused: () => paused, isWorkerFree: () => free,
    },
  });
  t.after(() => daemon.stop());
  await settle();
  assert.equal(server.requests.length, 0, 'paused: no request at start');
  daemon.trigger();
  await settle();
  assert.equal(server.requests.length, 0, 'still paused');
  paused = false;
  free = false;
  daemon.trigger();
  await settle();
  assert.equal(server.requests.length, 0, 'worker busy: no request');
  free = true;
  daemon.trigger();
  await waitForRequests(server, 1);
  assert.equal(server.requests.length, 1, 'one pull for the idle worker');
});

test('a change in queue/adhoc is debounced 2 s into a single pull, and stop() clears the timers and closes the watcher', async (t) => {
  const { env, pipelineDir } = setup(t);
  const c = clock();
  const timers = fakeTimers();
  const server = await claimServer(t, [{ body: { ok: true, task: null, retryAfterSec: 0 } }]);
  const watched = [];
  let closed = false;
  const daemon = startDaemon({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url },
    deps: {
      now: c.now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, log: noLog,
      watch: (dir, cb) => { watched.push({ dir, cb }); return { close() { closed = true; }, on() {} }; },
    },
  });
  await waitForRequests(server, 1);
  assert.equal(watched[0].dir, path.join(pipelineDir, 'queue', 'adhoc'));
  assert.equal(server.requests.length, 1);
  watched[0].cb();
  watched[0].cb();
  watched[0].cb();
  const debounces = timers.live().filter((x) => x.ms === DEBOUNCE_MS);
  assert.equal(debounces.length, 1, 'three changes leave one armed debounce timer');
  c.advance(DEBOUNCE_MS);
  timers.fireLast();
  await waitForRequests(server, 2);
  assert.equal(server.requests.length, 2, 'one pull for the burst of changes');
  daemon.stop();
  assert.equal(closed, true);
  assert.equal(timers.live().length, 0);
  daemon.trigger();
  await pause(150);
  assert.equal(server.requests.length, 2, 'no pull after stop');
});

test('pulls are serialized: a trigger while a pull is in flight waits and then runs exactly one more', async (t) => {
  const { env } = setup(t);
  const c = clock();
  const timers = fakeTimers();
  const server = await claimServer(t, [{ delayMs: 200, body: { ok: true, task: null, retryAfterSec: 0 } }]);
  const daemon = startDaemon({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url },
    deps: { now: c.now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, watch: () => ({ close() {}, on() {} }), log: noLog },
  });
  t.after(() => daemon.stop());
  await waitForRequests(server, 1);
  daemon.trigger();
  daemon.trigger();
  await pause(60);
  assert.equal(server.requests.length, 1, 'the first pull is still in flight: no second request');
  await waitForRequests(server, 2);
  await pause(60);
  assert.equal(server.requests.length, 2, 'the triggers made while in flight collapse into one more pull');
});

test('consecutive errors double the backoff up to a 60 second cap and stay there', async (t) => {
  const { env } = setup(t, { AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim' });
  const c = clock();
  const state = makeState();
  const deps = { now: c.now, log: noLog, fetch: async () => ({ ok: false, status: 503 }) };
  const waits = [];
  for (let i = 0; i < 8; i += 1) {
    const out = await pullOnce({ env, deps, state });
    waits.push(out.nextAllowedAt - c.now());
  }
  assert.deepEqual(waits, [30000, 60000, 60000, 60000, 60000, 60000, 60000, 60000]);
});

test('after the default 20 consecutive errors the pull gives up and sends no further claim', async (t) => {
  const { env } = setup(t, { AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim' });
  const c = clock();
  const state = makeState();
  let calls = 0;
  const deps = { now: c.now, log: noLog, fetch: async () => { calls += 1; return { ok: false, status: 503 }; } };
  for (let i = 0; i < 20; i += 1) await pullOnce({ env, deps, state });
  assert.equal(state.gaveUp, true);
  const before = calls;
  const out = await pullOnce({ env, deps, state });
  assert.equal(calls, before, 'no claim request once the pull has given up');
  assert.equal(out.gaveUp, true);
});

test('a huge retryAfterSec is clamped to one hour', async (t) => {
  const { env } = setup(t);
  const c = clock();
  const state = makeState();
  const deps = {
    now: c.now,
    log: noLog,
    ensureRepo: async () => {},
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, task: null, retryAfterSec: 1000000 }) }),
  };
  await pullOnce({ env: { ...env, AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim' }, deps, state });
  assert.equal(state.nextAllowedAt - c.now(), 3600 * 1000);
});

// --- fetch-failure logging and the give-up bound (pull.giveUpAfterFailures in the nodes config) ---

function nodesConfigWith(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'nodes.json');
  fs.writeFileSync(file, JSON.stringify(body));
  return file;
}

test('a fetch-failure log line carries the error code and message', async (t) => {
  const { env } = setup(t, { AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim' });
  const logged = [];
  const deps = {
    now: clock().now,
    log: (m) => logged.push(m),
    fetch: async () => { const e = new Error('connect refused'); e.code = 'ECONNREFUSED'; throw e; },
  };
  await pullOnce({ env, deps, state: makeState() });
  assert.equal(logged.length, 1);
  assert.match(logged[0], /ECONNREFUSED: connect refused/);
});

test('a URL in a fetch error is logged without its query string or credentials', async (t) => {
  const { env } = setup(t, { AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim' });
  const logged = [];
  const deps = {
    now: clock().now,
    log: (m) => logged.push(m),
    fetch: async () => { throw new Error('request to https://user:s3cret@git.example.test/x?token=abc123 failed'); },
  };
  await pullOnce({ env, deps, state: makeState() });
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].includes('abc123'), 'the query string is not logged');
  assert.ok(!logged[0].includes('s3cret'), 'the credentials are not logged');
  assert.ok(logged[0].includes('https://git.example.test/x'), 'the host and path are kept');
});

test('pull.giveUpAfterFailures = 3 in the nodes config gives up on the third consecutive failure', async (t) => {
  const cfg = nodesConfigWith(t, { nodes: {}, pull: { giveUpAfterFailures: 3 } });
  const { env } = setup(t, { AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim', AGENT_MANAGER_NODES_CONFIG: cfg });
  const c = clock();
  const state = makeState();
  let calls = 0;
  const deps = { now: c.now, log: noLog, fetch: async () => { calls += 1; return { ok: false, status: 503 }; } };
  await pullOnce({ env, deps, state });
  await pullOnce({ env, deps, state });
  assert.equal(state.gaveUp, false, 'not given up after two failures');
  await pullOnce({ env, deps, state });
  assert.equal(state.gaveUp, true);
  assert.equal(calls, 3);
  assert.ok(!Number.isNaN(Date.parse(state.gaveUpSince)), 'gaveUpSince is an ISO timestamp');
  assert.match(state.lastFailureReason, /HTTP 503/);
});

// --- give-up boundary, the config readers and the pull state file (pull.giveUpAfterFailures, pull.stateFile) ---

// Runs n consecutive failing pulls against a nodes config whose pull section is `pull` (undefined: no pull key); returns the state.
async function runFailures(t, pull, n) {
  const body = pull === undefined ? { nodes: {} } : { nodes: {}, pull };
  const cfg = nodesConfigWith(t, body);
  const { env } = setup(t, { AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim', AGENT_MANAGER_NODES_CONFIG: cfg });
  const c = clock();
  const state = makeState();
  const deps = { now: c.now, log: noLog, fetch: async () => ({ ok: false, status: 503 }) };
  for (let i = 0; i < n; i += 1) await pullOnce({ env, deps, state });
  return state;
}

test('the default give-up bound is 20: 19 consecutive failures do not give up and the 20th does', async (t) => {
  assert.equal((await runFailures(t, undefined, 19)).gaveUp, false, 'not given up after 19');
  assert.equal((await runFailures(t, undefined, 20)).gaveUp, true, 'given up after 20');
});

test('the config give-up bound is exact: N consecutive failures give up and N-1 do not', async (t) => {
  for (const n of [1, 5]) {
    assert.equal((await runFailures(t, { giveUpAfterFailures: n }, n - 1)).gaveUp, false, `not given up after ${n - 1}`);
    assert.equal((await runFailures(t, { giveUpAfterFailures: n }, n)).gaveUp, true, `given up after ${n}`);
  }
});

test('a pull.giveUpAfterFailures that is not a positive integer, or a pull section without the key, falls back to the default 20', async (t) => {
  for (const bad of [0, -2, 2.5, '3', null]) {
    assert.equal((await runFailures(t, { giveUpAfterFailures: bad }, 19)).gaveUp, false, `${JSON.stringify(bad)}: not given up after 19`);
    assert.equal((await runFailures(t, { giveUpAfterFailures: bad }, 20)).gaveUp, true, `${JSON.stringify(bad)}: given up after 20`);
  }
  assert.equal((await runFailures(t, {}, 19)).gaveUp, false, 'no key: not given up after 19');
  assert.equal((await runFailures(t, {}, 20)).gaveUp, true, 'no key: given up after 20');
});

test('giving up writes the gave-up record to pull.stateFile', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'pull-state.json');
  const state = await runFailures(t, { giveUpAfterFailures: 2, stateFile }, 2);
  assert.equal(state.gaveUp, true);
  const record = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(record.state, 'gave-up');
  assert.equal(record.failures, 2);
  assert.equal(record.since, state.gaveUpSince);
  assert.match(record.lastFailureReason, /HTTP 503/);
});

test('stateFileFrom reads pull.stateFile from the nodes config, trimmed, and gives null when unset, blank, absent or unreadable', (t) => {
  const file = nodesConfigWith(t, { pull: { stateFile: '  /var/lib/x/pull.json  ' } });
  assert.equal(stateFileFrom({ AGENT_MANAGER_NODES_CONFIG: file }), '/var/lib/x/pull.json');
  assert.equal(stateFileFrom({}), null, 'no config env var');
  assert.equal(stateFileFrom({ AGENT_MANAGER_NODES_CONFIG: nodesConfigWith(t, { pull: { stateFile: '   ' } }) }), null, 'blank');
  assert.equal(stateFileFrom({ AGENT_MANAGER_NODES_CONFIG: nodesConfigWith(t, { pull: {} }) }), null, 'no key');
  assert.equal(stateFileFrom({ AGENT_MANAGER_NODES_CONFIG: path.join(os.tmpdir(), 'node-pull-no-such-nodes.json') }), null, 'unreadable');
});

test('writePullState does nothing without a state file, and logs rather than throws on a write error', (t) => {
  const writes = [];
  const realWrite = process.stderr.write;
  process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
  t.after(() => { process.stderr.write = realWrite; });
  assert.doesNotThrow(() => writePullState(null, { state: 'gave-up' }));
  assert.deepEqual(writes, [], 'no state file: nothing written or logged');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-wps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  assert.doesNotThrow(() => writePullState(path.join(blocker, 'state.json'), { state: 'gave-up' }));
  assert.equal(writes.length, 1, 'a write error is logged once');
  assert.match(writes[0], /could not write pull state/);
});

// --- the request body never carries an empty classes list (HUB0416 corrective) ---
// An absent classes key means "no class filter" on the claim side; claimNext filters with Array.isArray(classes) && !classes.includes(...),
// so an empty array would filter out every task and a node started with the daemon would never claim anything.

async function bodyFor(t, depsExtra) {
  const { env } = setup(t);
  const server = await claimServer(t, [{ body: { ok: true, task: null, retryAfterSec: 0 } }]);
  await pullOnce({ env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url }, deps: { log: noLog, ensureRepo: async () => {}, ...depsExtra } });
  assert.equal(server.requests.length, 1);
  return server.requests[0].body;
}

// --- the held-id cap (maxHeldIds from the registry reply; HELD_IDS_DEFAULT before one arrives or after a refusal) ---

const CAP_IDS = (n) => Array.from({ length: n }, (_, i) => 'id-' + i);
const claimEnv = (env) => ({ ...env, AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim' });

// A stubbed fetch that answers each claim from the scripted replies (the last one repeats); a { refused: true } entry answers HTTP 503.
function capFetch(replies) {
  const sent = [];
  let i = 0;
  const fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    const r = replies[Math.min(i, replies.length - 1)];
    i += 1;
    return r.refused ? { ok: false, status: 503 } : { ok: true, status: 200, json: async () => r.body };
  };
  return { fetch, sent };
}

// Deps whose heldIds records the limit it was called with and returns `count` ids.
function capDeps(fetch, limits, count) {
  return {
    log: noLog,
    ensureRepo: async () => {},
    fetch,
    heldIds: (log, limit) => { limits.push(limit); return CAP_IDS(count); },
  };
}

const IDLE = { ok: true, task: null, retryAfterSec: 0 };

test('the held-id cap: before any reply the held list is asked for 1000 ids', async (t) => {
  const { env } = setup(t);
  const { fetch } = capFetch([{ body: IDLE }]);
  const limits = [];
  await pullOnce({ env: claimEnv(env), deps: capDeps(fetch, limits, 3), state: makeState() });
  assert.deepEqual(limits, [1000]);
});

test('the held-id cap: a reply with maxHeldIds 5000 makes the next claim ask for 5000, and a list over 1000 ids is sent', async (t) => {
  const { env } = setup(t);
  const { fetch, sent } = capFetch([{ body: { ...IDLE, maxHeldIds: 5000 } }]);
  const limits = [];
  const deps = capDeps(fetch, limits, 1500);
  const state = makeState();
  await pullOnce({ env: claimEnv(env), deps, state });
  await pullOnce({ env: claimEnv(env), deps, state });
  assert.deepEqual(limits, [1000, 5000]);
  assert.equal(sent[1].held.length, 1500);
});

test('the held-id cap: a later reply without maxHeldIds returns the next claim to 1000', async (t) => {
  const { env } = setup(t);
  const { fetch } = capFetch([{ body: { ...IDLE, maxHeldIds: 5000 } }, { body: IDLE }]);
  const limits = [];
  const deps = capDeps(fetch, limits, 3);
  const state = makeState();
  await pullOnce({ env: claimEnv(env), deps, state });
  await pullOnce({ env: claimEnv(env), deps, state });
  await pullOnce({ env: claimEnv(env), deps, state });
  assert.deepEqual(limits, [1000, 5000, 1000]);
});

test('the held-id cap: a refused claim gives 1000 on the next claim', async (t) => {
  const { env } = setup(t);
  const { fetch } = capFetch([{ body: { ...IDLE, maxHeldIds: 5000 } }, { refused: true }]);
  const limits = [];
  const deps = capDeps(fetch, limits, 3);
  const state = makeState();
  await pullOnce({ env: claimEnv(env), deps, state });
  await pullOnce({ env: claimEnv(env), deps, state });
  await pullOnce({ env: claimEnv(env), deps, state });
  assert.deepEqual(limits, [1000, 5000, 1000]);
});

test('the held-id cap: maxHeldIds of 0, the string 5000 or -1 is ignored and the next claim asks for 1000', async (t) => {
  for (const value of [0, '5000', -1]) {
    const { env } = setup(t);
    const { fetch } = capFetch([{ body: { ...IDLE, maxHeldIds: value } }]);
    const limits = [];
    const deps = capDeps(fetch, limits, 3);
    const state = makeState();
    await pullOnce({ env: claimEnv(env), deps, state });
    await pullOnce({ env: claimEnv(env), deps, state });
    assert.deepEqual(limits, [1000, 1000], JSON.stringify(value));
  }
});

test('without deps.classes the request body has exactly the key id', async (t) => {
  const body = await bodyFor(t, {});
  assert.deepEqual(Object.keys(body), ['id']);
  assert.deepEqual(body, { id: NODE_ID });
});

test('with deps.classes the request body carries them, in order', async (t) => {
  assert.deepEqual(await bodyFor(t, { classes: ['adhoc', 'pending'] }), { id: NODE_ID, classes: ['adhoc', 'pending'] });
});

test('an empty deps.classes array sends no classes key', async (t) => {
  const body = await bodyFor(t, { classes: [] });
  assert.equal('classes' in body, false);
  assert.deepEqual(body, { id: NODE_ID });
});

test('the default request really claims a task through claimNext, while an empty classes array would claim nothing', async (t) => {
  const { claimNext } = require('./node-claim.js');
  const body = await bodyFor(t, {});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-claim-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pipe = path.join(root, 'pipe');
  fs.mkdirSync(path.join(pipe, 'queue', 'pending'), { recursive: true });
  fs.writeFileSync(path.join(pipe, 'queue', 'pending', 't-claimable.json'), JSON.stringify({ id: 't-claimable', title: 't-claimable' }));
  const nodesDir = path.join(root, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  const env = { AGENT_MANAGER_NODES_DIR: nodesDir };
  // What the registry does with the default body: no classes key -> no filter -> the task is claimed.
  const got = claimNext({ nodeId: body.id, claimant: body.id, classes: body.classes, pipelineDirs: [pipe], env, now: Date.now(), readRemote: () => '' });
  assert.ok(got, 'the default request claims the pending task');
  assert.equal(got.task.id, 't-claimable');
  // The old body ({id, classes: []}) is the defect this corrective removes: it claims nothing.
  fs.rmSync(path.join(nodesDir, 'leases.json'), { force: true });
  assert.equal(claimNext({ nodeId: body.id, claimant: body.id, classes: [], pipelineDirs: [pipe], env, now: Date.now(), readRemote: () => '' }), null);
});

// --- idle and took-task logging (wok idle answers were silent before) ---

test('an idle answer with retryAfterSec 60 logs exactly one idle line', async (t) => {
  const { env } = setup(t);
  const lines = [];
  const server = await claimServer(t, [{ body: { ok: true, task: null, retryAfterSec: 60 } }]);
  await pullOnce({ env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url }, deps: { log: (m) => lines.push(m), ensureRepo: async () => {} } });
  assert.deepEqual(lines, ['node-pull: idle; wok asked to retry in 60 s']);
});

test('an idle answer without retryAfterSec logs the line with unknown', async (t) => {
  const { env } = setup(t);
  const lines = [];
  const server = await claimServer(t, [{ body: { ok: true, task: null } }]);
  await pullOnce({ env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url }, deps: { log: (m) => lines.push(m), ensureRepo: async () => {} } });
  assert.deepEqual(lines, ['node-pull: idle; wok asked to retry in unknown s']);
});

test('a task answer logs only the took-task line, never the idle line', async (t) => {
  const { env } = setup(t);
  const lines = [];
  const server = await claimServer(t, [{ body: { ok: true, task: { id: 't-log' }, repo: { remoteUrl: 'https://example.invalid/r.git' } } }]);
  await pullOnce({ env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url }, deps: { log: (m) => lines.push(m), ensureRepo: async () => {} } });
  assert.deepEqual(lines, ['node-pull: took task t-log']);
});

// --- watched queues, the drafting-lease gate and the safety re-check timer (HUB0434 2/2) ---
const { SAFETY_RECHECK_MS } = require('./node-pull.js');

// Records every directory the daemon asks to watch, with the callback it registered.
function recordingWatch() {
  const watched = [];
  const watch = (dir, cb) => { const handle = { dir, cb, close() {}, on() {} }; watched.push(handle); return handle; };
  return { watched, watch };
}

// True while a worker's drafting directory holds a leased record.
function hasLeaseIn(dir) {
  try { return fs.readdirSync(dir).some((f) => f.endsWith('.json')); } catch (e) { return false; }
}

test('the daemon watches exactly the six queue dirs under the pipeline dir', async (t) => {
  const { env, pipelineDir } = setup(t);
  const server = await claimServer(t, [{ body: { ok: true, task: null, retryAfterSec: 0 } }]);
  const timers = fakeTimers();
  const w = recordingWatch();
  const daemon = startDaemon({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url },
    deps: { now: clock().now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, watch: w.watch, log: noLog },
  });
  t.after(() => daemon.stop());
  await waitForRequests(server, 1);
  const got = w.watched.map((x) => x.dir).sort();
  const want = ['adhoc', 'pending', 'blocked', 'review', 'node-outbox', 'drafting'].map((name) => path.join(pipelineDir, 'queue', name)).sort();
  assert.deepEqual(got, want);
});

test('a change under queue/pending claims once while the worker is free and nothing while a leased record sits in drafting/<worker>', async (t) => {
  const { env, pipelineDir } = setup(t);
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'pending'), { recursive: true });
  const workerDraft = path.join(pipelineDir, 'queue', 'drafting', NODE_ID);
  const server = await claimServer(t, [{ body: { ok: true, task: null, retryAfterSec: 0 } }]);
  const timers = fakeTimers();
  const w = recordingWatch();
  const daemon = startDaemon({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url },
    deps: { now: clock().now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, watch: w.watch, log: noLog, isWorkerFree: () => !hasLeaseIn(workerDraft) },
  });
  t.after(() => daemon.stop());
  await waitForRequests(server, 1);
  assert.equal(server.requests.length, 1, 'one pull at start');
  const pendingWatch = w.watched.find((x) => x.dir === path.join(pipelineDir, 'queue', 'pending'));
  assert.ok(pendingWatch, 'queue/pending is watched');
  pendingWatch.cb();
  timers.fireLast();
  await waitForRequests(server, 2);
  assert.equal(server.requests.length, 2, 'a pending change with the worker free claims once');
  fs.mkdirSync(workerDraft, { recursive: true });
  fs.writeFileSync(path.join(workerDraft, 't-held.json'), JSON.stringify({ id: 't-held', leasedTo: NODE_ID }));
  pendingWatch.cb();
  timers.fireLast();
  await settle();
  assert.equal(server.requests.length, 2, 'a leased record in drafting blocks the claim');
});

test('the safety re-check timer is armed after a successful claim and fires exactly one more pull', async (t) => {
  const { env } = setup(t);
  const timers = fakeTimers();
  const w = recordingWatch();
  const server = await claimServer(t, [{ body: { ok: true, task: { id: 't-safe' }, repo: { remoteUrl: 'https://example.invalid/r.git' } } }]);
  let slots = 1; // the node is full after each claim: an arrival now looks for a free slot at once
  const daemon = startDaemon({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url },
    deps: { now: clock().now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, watch: w.watch, log: noLog, ensureRepo: async () => {}, writeAdhoc: () => true, isWorkerFree: () => server.requests.length < slots },
  });
  t.after(() => daemon.stop());
  await waitForRequests(server, 1);
  const armed = timers.live();
  assert.equal(armed.length, 1, 'exactly one timer armed after the successful claim');
  assert.equal(armed[0].ms, SAFETY_RECHECK_MS);
  slots = 2;
  timers.fireLast();
  await waitForRequests(server, 2);
  await settle();
  assert.equal(server.requests.length, 2, 'the safety timer fires exactly one more pull');
});

test('a claim with no repo.remoteUrl names the task in the log and returns its lease through /release', async (t) => {
  const { env } = setup(t);
  const logs = [];
  const calls = [];
  const fetchStub = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body), auth: opts.headers.Authorization });
    if (url.endsWith('/claim')) return { ok: true, json: async () => ({ ok: true, task: { id: 'no-remote-1' } }) };
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const out = await pullOnce({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim' },
    deps: { fetch: fetchStub, log: (m) => logs.push(m), ensureRepo: async () => {} },
  });
  assert.ok(out.error);
  assert.match(logs.join('\n'), /no repo\.remoteUrl \(task no-remote-1\)/);
  const release = calls.find((c) => c.url === 'http://127.0.0.1:1/release');
  assert.ok(release, 'a /release request was sent');
  assert.deepStrictEqual(release.body, { id: NODE_ID, taskId: 'no-remote-1' });
  assert.strictEqual(release.auth, `Bearer ${TOKEN}`);
});

test('a failing /release never throws and the pull still reports the missing remote', async (t) => {
  const { env } = setup(t);
  const fetchStub = async (url) => {
    if (url.endsWith('/claim')) return { ok: true, json: async () => ({ ok: true, task: { id: 'no-remote-2' } }) };
    throw new Error('network down');
  };
  const out = await pullOnce({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim' },
    deps: { fetch: fetchStub, log: () => {}, ensureRepo: async () => {} },
  });
  assert.match(out.error, /no repo\.remoteUrl \(task no-remote-2\)/);
});

// --- the claim request carries the node's held task ids (never an empty list) ---

test('deps.heldIds adds a held key with the ids to the request body, next to id and classes', async (t) => {
  assert.deepEqual(await bodyFor(t, { heldIds: () => ['a', 'b'] }), { id: NODE_ID, held: ['a', 'b'] });
  assert.deepEqual(await bodyFor(t, { classes: ['adhoc'], heldIds: () => ['a'] }), { id: NODE_ID, classes: ['adhoc'], held: ['a'] });
});

test('an empty, failing or malformed heldIds sends no held key and the claim still goes out', async (t) => {
  assert.deepEqual(await bodyFor(t, { heldIds: () => [] }), { id: NODE_ID });
  assert.deepEqual(await bodyFor(t, { heldIds: () => { throw new Error('boom'); } }), { id: NODE_ID });
  assert.deepEqual(await bodyFor(t, { heldIds: () => 'not a list' }), { id: NODE_ID });
  assert.deepEqual(await bodyFor(t, { heldIds: () => [1, null, '', 'ok'] }), { id: NODE_ID, held: ['ok'] });
});

// --- FF-2 of 'Dispatch claims never leak': the claim request says what the node has in flight and what it ended as blocked ---

test('deps.inFlightIds adds an inflight key, even an empty one, and blocked rides along only when it has ids', async (t) => {
  assert.deepEqual(await bodyFor(t, { inFlightIds: () => ['a'] }), { id: NODE_ID, inflight: ['a'] });
  assert.deepEqual(await bodyFor(t, { inFlightIds: () => [] }), { id: NODE_ID, inflight: [] });
  assert.deepEqual(await bodyFor(t, { inFlightIds: () => ['a'], blockedIds: () => ['b1', 'b2'] }), { id: NODE_ID, inflight: ['a'], blocked: ['b1', 'b2'] });
  assert.deepEqual(await bodyFor(t, { inFlightIds: () => ['a'], blockedIds: () => [] }), { id: NODE_ID, inflight: ['a'] });
});

test('without a readable in-flight list nothing about in-flight or blocked is sent, and malformed entries are dropped', async (t) => {
  assert.deepEqual(await bodyFor(t, {}), { id: NODE_ID });
  assert.deepEqual(await bodyFor(t, { inFlightIds: () => { throw new Error('boom'); }, blockedIds: () => ['b'] }), { id: NODE_ID });
  assert.deepEqual(await bodyFor(t, { inFlightIds: () => 'nope', blockedIds: () => ['b'] }), { id: NODE_ID });
  assert.deepEqual(await bodyFor(t, { inFlightIds: () => [1, '', 'ok'], blockedIds: () => { throw new Error('boom'); } }), { id: NODE_ID, inflight: ['ok'] });
  assert.deepEqual(await bodyFor(t, { inFlightIds: () => ['a'], blockedIds: () => [2, '', 'b'] }), { id: NODE_ID, inflight: ['a'], blocked: ['b'] });
});

// Escalations (owner 2026-12-10): a claim stamped for this node archives the node's old copies before it is written, so it is not a dead duplicate.
test('a claim stamped for this node archives its old blocked and node-sent copies, then writes the new copy', async (t) => {
  const { pipelineDir, env } = setup(t);
  for (const d of ['blocked', 'node-sent']) {
    fs.mkdirSync(path.join(pipelineDir, 'queue', d), { recursive: true });
    fs.writeFileSync(path.join(pipelineDir, 'queue', d, 't-esc.json'), JSON.stringify({ id: 't-esc', old: d }));
  }
  const server = await claimServer(t, [{ body: { ok: true, task: { id: 't-esc', pinnedWorker: NODE_ID }, repo: { remoteUrl: 'https://example.invalid/r.git' } } }]);
  const out = await pullOnce({ env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url }, deps: { ensureRepo: async () => {}, log: noLog } });
  assert.equal(out.task.id, 't-esc');
  assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'blocked', 't-esc.json')), false);
  assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'node-sent', 't-esc.json')), false);
  assert.equal(fs.readdirSync(path.join(pipelineDir, 'held', 'stale-copies')).filter((f) => f.endsWith('-t-esc.json')).length, 2);
  const written = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'adhoc', 't-esc.json'), 'utf8'));
  assert.equal(written.leasedTo, NODE_ID);
  assert.equal(written.old, undefined, 'the new copy is the claimed task, not an old one');
});

test('an unstamped claim archives old copies just like a stamped one', async (t) => {
  const { pipelineDir, env } = setup(t);
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'blocked'), { recursive: true });
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'blocked', 't-plain.json'), JSON.stringify({ id: 't-plain' }));
  const server = await claimServer(t, [{ body: { ok: true, task: { id: 't-plain' }, repo: { remoteUrl: 'https://example.invalid/r.git' } } }]);
  const out = await pullOnce({ env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url }, deps: { ensureRepo: async () => {}, log: noLog } });
  assert.equal(out.task.id, 't-plain');
  assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'blocked', 't-plain.json')), false);
  assert.equal(fs.readdirSync(path.join(pipelineDir, 'held', 'stale-copies')).filter((f) => f.endsWith('-t-plain.json')).length, 1);
  const written = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'adhoc', 't-plain.json'), 'utf8'));
  assert.equal(written.leasedTo, NODE_ID);
});

test('pullTaskOnce mismatch: releases only the task that came, logs it, and refuses', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-task-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const posts = [];
  const logs = [];
  const written = [];
  const out = await pullTaskOnce({ taskId: 'HUB0003', env: taskEnv(t, dir), deps: {
    heldIds: () => [],
    fetch: async (url, init) => {
      posts.push({ url, body: JSON.parse(init.body) });
      if (url === 'stub://claim') return { ok: true, status: 200, json: async () => ({ ok: true, task: { id: 'HUB0009', title: 'other' }, repo: { remoteUrl: 'https://example.invalid/r.git' } }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    ensureRepo: async () => ({ ok: true }),
    writeAdhoc: (p, record) => { written.push(record); return true; },
    log: (line) => logs.push(line),
  } });
  assert.equal(out.result, 'refused');
  const releases = posts.filter((p) => p.url === 'stub://release');
  assert.equal(releases.length, 1);
  assert.deepEqual(releases[0].body, { id: 'node-a', taskId: 'HUB0009' });
  assert.equal(posts.filter((p) => p.url === 'stub://claim').length, 1);
  assert.ok(logs.includes('wok lent HUB0009 for a claim naming HUB0003; leaving it to lease expiry'), JSON.stringify(logs));
  assert.equal(written.length, 0);
});

test('pullTaskOnce null task: sends no release and writes no mismatch log', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-task-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const posts = [];
  const logs = [];
  const out = await pullTaskOnce({ taskId: 'HUB0004', env: taskEnv(t, dir), deps: {
    heldIds: () => [],
    fetch: async (url, init) => {
      posts.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true, task: null }) };
    },
    ensureRepo: async () => ({ ok: true }),
    writeAdhoc: () => true,
    log: (line) => logs.push(line),
  } });
  assert.equal(out.result, 'refused');
  assert.equal(posts.length, 1);
  assert.equal(posts.filter((p) => p.url === 'stub://release').length, 0);
  assert.equal(logs.filter((l) => l.includes('wok lent')).length, 0);
});

// FF-10 targeted pull: fetch and the other side effects are injected, so no test reaches a live claim URL.
function taskEnv(t, dir) {
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-task-'));
  t.after(() => fs.rmSync(tokenDir, { recursive: true, force: true }));
  const tokenFile = path.join(tokenDir, 'token');
  fs.writeFileSync(tokenFile, 'tok\n');
  return { AGENT_MANAGER_CLAIM_URL: 'stub://claim', AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_NODE_ID: 'node-a', AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile };
}

test('pullTaskOnce found: claims the named task and writes it to adhoc stamped leasedTo', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-task-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const written = [];
  const ensured = [];
  const out = await pullTaskOnce({ taskId: 'HUB0001', env: taskEnv(t, dir), deps: {
    heldIds: () => [],
    fetch: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true, task: { id: 'HUB0001', title: 'x' }, repo: { remoteUrl: 'https://example.invalid/r.git' } }) };
    },
    ensureRepo: async (info) => { ensured.push(info); return { ok: true }; },
    writeAdhoc: (p, record) => { written.push(record); return true; },
    log: () => {},
  } });
  assert.deepEqual(out, { taskId: 'HUB0001', result: 'found', reason: null });
  assert.deepEqual(ensured, [{ remoteUrl: 'https://example.invalid/r.git' }]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { id: 'node-a', task: 'HUB0001' });
  assert.equal(written.length, 1);
  assert.equal(written[0].leasedTo, 'node-a');
});

test('pullTaskOnce refused: wok refuses the named task and its reason is returned unchanged', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-task-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const written = [];
  const out = await pullTaskOnce({ taskId: 'HUB0002', env: taskEnv(t, dir), deps: {
    heldIds: () => [],
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, task: null, reason: 'leased to another node' }) }),
    ensureRepo: async () => ({ ok: true }),
    writeAdhoc: (p, record) => { written.push(record); return true; },
    log: () => {},
  } });
  assert.deepEqual(out, { taskId: 'HUB0002', result: 'refused', reason: 'leased to another node' });
  assert.equal(written.length, 0);
});

test('pullTaskOnce held: a task this node already holds is not claimed again', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-task-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let fetched = 0;
  const out = await pullTaskOnce({ taskId: 'HUB0003', env: taskEnv(t, dir), deps: {
    heldIds: () => ['HUB0003'],
    fetch: async () => { fetched += 1; throw new Error('must not claim'); },
    log: () => {},
  } });
  assert.deepEqual(out, { taskId: 'HUB0003', result: 'held', reason: 'already held by this node' });
  assert.equal(fetched, 0);
});

test('pullTaskOnce refuses a claim answer whose ok is not true, even when it names the task', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-task-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const written = [];
  const out = await pullTaskOnce({ taskId: 'HUB0004', env: taskEnv(t, dir), deps: {
    heldIds: () => [],
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: false, task: { id: 'HUB0004' }, repo: { remoteUrl: 'https://example.invalid/r.git' } }) }),
    ensureRepo: async () => ({ ok: true }),
    writeAdhoc: (p, record) => { written.push(record); return true; },
    log: () => {},
  } });
  assert.deepEqual(out, { taskId: 'HUB0004', result: 'refused', reason: 'claim response was not ok' });
  assert.equal(written.length, 0);
});

test('pullTaskOnce refuses a claim that hands out a different task than the one asked for', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-task-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const written = [];
  const out = await pullTaskOnce({ taskId: 'HUB0005', env: taskEnv(t, dir), deps: {
    heldIds: () => [],
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, task: { id: 'HUB0006' }, repo: { remoteUrl: 'https://example.invalid/r.git' } }) }),
    ensureRepo: async () => ({ ok: true }),
    writeAdhoc: (p, record) => { written.push(record); return true; },
    log: () => {},
  } });
  assert.deepEqual(out, { taskId: 'HUB0005', result: 'refused', reason: 'wok did not hand out task HUB0005' });
  assert.equal(written.length, 0);
});

test('pullTaskOnce hold: a named refusal with retryAfterSec is not sent again while it stands, and is sent again once it has passed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-task-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 5000000;
  let sent = 0;
  const deps = {
    heldIds: () => [],
    now: () => now,
    fetch: async () => { sent += 1; return { ok: true, status: 200, json: async () => ({ ok: true, task: null, reason: 'leased to another node', retryAfterSec: 60 }) }; },
    ensureRepo: async () => ({ ok: true }),
    writeAdhoc: () => true,
    log: () => {},
  };
  const env = taskEnv(t, dir);
  const first = await pullTaskOnce({ taskId: 'HOLD-A', env, deps });
  assert.equal(first.reason, 'leased to another node');
  assert.equal(sent, 1);
  now += 59000;
  const second = await pullTaskOnce({ taskId: 'HOLD-A', env, deps });
  assert.equal(second.reason, 'leased to another node');
  assert.equal(sent, 1, 'not re-sent while the refusal stands');
  now += 1000;
  await pullTaskOnce({ taskId: 'HOLD-A', env, deps });
  assert.equal(sent, 2, 'sent again once retryAfterSec has passed');
});

test('pullTaskOnce hold: a task null answer with no reason is not held, so the id is sent again', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-task-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let sent = 0;
  const deps = {
    heldIds: () => [],
    now: () => 7000000,
    fetch: async () => { sent += 1; return { ok: true, status: 200, json: async () => ({ ok: true, task: null, retryAfterSec: 60 }) }; },
    ensureRepo: async () => ({ ok: true }),
    writeAdhoc: () => true,
    log: () => {},
  };
  const env = taskEnv(t, dir);
  await pullTaskOnce({ taskId: 'HOLD-B', env, deps });
  await pullTaskOnce({ taskId: 'HOLD-B', env, deps });
  assert.equal(sent, 2, 'nothing was stored, so the second ask goes out');
});

test('pullTaskOnce hold: a refusal with no retryAfterSec holds the id until restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-task-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 8000000;
  let sent = 0;
  const deps = {
    heldIds: () => [],
    now: () => now,
    fetch: async () => { sent += 1; return { ok: true, status: 200, json: async () => ({ ok: true, task: null, reason: 'pinned-to-another-worker' }) }; },
    ensureRepo: async () => ({ ok: true }),
    writeAdhoc: () => true,
    log: () => {},
  };
  const env = taskEnv(t, dir);
  const first = await pullTaskOnce({ taskId: 'HOLD-C', env, deps });
  assert.equal(first.reason, 'pinned-to-another-worker');
  now += 24 * 3600 * 1000;
  const later = await pullTaskOnce({ taskId: 'HOLD-C', env, deps });
  assert.equal(later.reason, 'pinned-to-another-worker');
  assert.equal(sent, 1, 'no expiry: the id is not sent again in this process');
});

test('pullTaskOnce refuses a claim with no repo.remoteUrl and writes nothing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-task-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const written = [];
  const ensured = [];
  const out = await pullTaskOnce({ taskId: 'HUB0007', env: taskEnv(t, dir), deps: {
    heldIds: () => [],
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, task: { id: 'HUB0007' }, repo: {} }) }),
    ensureRepo: async (info) => { ensured.push(info); return { ok: true }; },
    writeAdhoc: (p, record) => { written.push(record); return true; },
    log: () => {},
  } });
  assert.deepEqual(out, { taskId: 'HUB0007', result: 'refused', reason: 'claim response has no repo.remoteUrl (task HUB0007)' });
  assert.equal(ensured.length, 0);
  assert.equal(written.length, 0);
});

// --- resume from a gave-up state on a heartbeat.okMarker event (no timers) ---

async function gaveUpDaemon(t, fetchFn) {
  const { env, root } = setup(t);
  const marker = path.join(root, 'ok-marker');
  const cfg = nodesConfigWith(t, { pull: { giveUpAfterFailures: 1 }, heartbeat: { okMarker: marker } });
  const timers = fakeTimers();
  const watchers = [];
  const fetches = [];
  const log = [];
  const daemon = startDaemon({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim', AGENT_MANAGER_NODES_CONFIG: cfg },
    deps: {
      now: clock().now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, log: (m) => log.push(m), wokRecover: null,
      watch: (p, cb) => { const w = { path: p, cb, closed: false, close() { w.closed = true; }, on() {} }; watchers.push(w); return w; },
      fetch: async (...a) => { fetches.push(a); return fetchFn(fetches.length); },
    },
  });
  t.after(() => daemon.stop());
  await settle();
  return { daemon, timers, watchers, fetches, marker, log };
}

const okReply = { ok: true, status: 200, json: async () => ({ ok: true, task: null, retryAfterSec: 0 }) };

test('a gave-up daemon resumes on a marker event when the fetch succeeds, with no timer armed before the resume', async (t) => {
  const h = await gaveUpDaemon(t, (n) => (n === 1 ? { ok: false, status: 503 } : okReply));
  assert.equal(h.fetches.length, 1, 'first pull failed and gave up');
  assert.equal(h.timers.timers.length, 0, 'zero timers scheduled once gave up');
  const w = h.watchers.find((x) => x.path === h.marker);
  assert.ok(w, 'the marker file is watched');
  w.cb();
  w.cb();
  await settle();
  assert.equal(h.fetches.length, 2, 'exactly one fetch for the resume');
  assert.ok(h.log.some((m) => /resumed from gave-up/.test(m)));
  assert.ok(h.timers.timers.every((x) => x.ms === 10 * 60 * 1000), 'only the normal-path safety timer is armed afterwards');
  w.cb();
  await settle();
  assert.equal(h.fetches.length, 2, 'no resume fetch when not gave-up');
});

test('a failed resume stays gave-up and schedules no timer', async (t) => {
  const h = await gaveUpDaemon(t, () => ({ ok: false, status: 503 }));
  const w = h.watchers.find((x) => x.path === h.marker);
  w.cb();
  await settle();
  assert.equal(h.fetches.length, 2, 'one fetch for the resume');
  assert.ok(h.log.some((m) => /still gave up/.test(m)));
  assert.equal(h.timers.timers.length, 0);
  w.cb();
  await settle();
  assert.equal(h.fetches.length, 3, 'each marker event is one more attempt');
  h.daemon.trigger();
  await settle();
  assert.equal(h.fetches.length, 3, 'a normal trigger still does nothing while gave-up');
});

test('stop() closes the marker watcher and a later marker event fetches nothing', async (t) => {
  const h = await gaveUpDaemon(t, () => ({ ok: false, status: 503 }));
  const w = h.watchers.find((x) => x.path === h.marker);
  h.daemon.stop();
  assert.equal(w.closed, true);
  w.cb();
  await settle();
  assert.equal(h.fetches.length, 1);
});

// Background arrivals: the next claim does not wait for the repo of the last task.
const REPO_A = 'https://example.invalid/r-a.git';
const REPO_B = 'https://example.invalid/r-b.git';

// A daemon whose ensureRepo waits until the test settles it. tasks: [[id, repo url], ...], handed out in order; after them the server answers idle.
async function arrivalDaemon(t, tasks, isWorkerFree = () => true) {
  const { env, pipelineDir } = setup(t);
  const server = await claimServer(t, [
    ...tasks.map(([id, remoteUrl]) => ({ body: { ok: true, task: { id }, repo: { remoteUrl } } })),
    { body: { ok: true, task: null, retryAfterSec: 600 } },
  ]);
  const timers = fakeTimers();
  const clones = []; // one entry per ensureRepo call, in order: { url, resolve, reject }
  const ensureRepo = ({ remoteUrl }) => new Promise((resolve, reject) => { clones.push({ url: remoteUrl, resolve, reject }); });
  const daemon = startDaemon({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url },
    deps: {
      now: clock().now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, watch: () => ({ close() {}, on() {} }), log: noLog,
      ensureRepo, isWorkerFree, heldIds: () => [], inFlightIds: () => [], wokRecover: null,
    },
  });
  t.after(() => daemon.stop());
  const written = (id) => fs.existsSync(path.join(pipelineDir, 'queue', 'adhoc', `${id}.json`));
  return { server, timers, clones, written };
}

test('while task A is still being cloned a second claim is sent that names A as held and in flight, and task B is written', async (t) => {
  const h = await arrivalDaemon(t, [['t-a', REPO_A], ['t-b', REPO_B]]);
  await waitForRequests(h.server, 3);
  assert.deepEqual(h.clones.map((c) => c.url), [REPO_A, REPO_B]);
  assert.deepEqual(h.server.requests[1].body.held, ['t-a']);
  assert.deepEqual(h.server.requests[1].body.inflight, ['t-a']);
  h.clones[1].resolve({});
  await settle();
  assert.equal(h.written('t-b'), true, 'B is written while A is still being cloned');
  assert.equal(h.written('t-a'), false);
});

test('an arriving task counts as a used slot: no further claim until it has arrived, and the safety timer is armed meanwhile', async (t) => {
  let inUse = 1;
  const h = await arrivalDaemon(t, [['t-a', REPO_A]], (arriving) => inUse + arriving < 2);
  await waitForRequests(h.server, 1);
  await pause(50);
  assert.equal(h.server.requests.length, 1, 'one slot in use and one task arriving fill both slots');
  assert.deepEqual(h.timers.live().map((x) => x.ms), [SAFETY_RECHECK_MS]);
  inUse = 0;
  h.clones[0].resolve({});
  await waitForRequests(h.server, 2);
  assert.equal(h.server.requests.length, 2, 'the arrival itself starts the next claim');
});

test('two tasks of the same repo are never cloned at the same time', async (t) => {
  const h = await arrivalDaemon(t, [['t-a', REPO_A], ['t-c', REPO_A]]);
  await waitForRequests(h.server, 3);
  assert.equal(h.clones.length, 1, 'the second one waits for the first');
  h.clones[0].resolve({});
  await settle();
  assert.equal(h.clones.length, 2);
  h.clones[1].resolve({});
  await settle();
  assert.deepEqual([h.written('t-a'), h.written('t-c')], [true, true]);
});

test('when the first clone fails, the next task of the same repo is still written', async (t) => {
  const h = await arrivalDaemon(t, [['t-a', REPO_A], ['t-c', REPO_A]]);
  await waitForRequests(h.server, 3);
  h.clones[0].reject(new Error('clone failed'));
  await settle();
  h.clones[1].resolve({});
  await settle();
  assert.deepEqual([h.written('t-a'), h.written('t-c')], [false, true]);
});

// --- pull state file (pull.stateFile in the nodes config) ---

test('give-up writes the gave-up record with four fields to pull.stateFile', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'pull-state.json');
  const cfg = nodesConfigWith(t, { nodes: {}, pull: { giveUpAfterFailures: 2, stateFile } });
  const { env } = setup(t, { AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim', AGENT_MANAGER_NODES_CONFIG: cfg });
  const state = makeState();
  const deps = { now: clock().now, log: noLog, fetch: async () => ({ ok: false, status: 503 }) };
  await pullOnce({ env, deps, state });
  await pullOnce({ env, deps, state });
  const record = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.deepEqual(Object.keys(record).sort(), ['failures', 'lastFailureReason', 'since', 'state']);
  assert.equal(record.state, 'gave-up');
  assert.equal(record.since, state.gaveUpSince);
  assert.equal(record.failures, 2);
  assert.match(record.lastFailureReason, /HTTP 503/);
});

test('a successful resume rewrites the state file as ok and keeps the since of the give-up', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'pull-state.json');
  const markerFile = path.join(dir, 'ok.marker');
  fs.writeFileSync(markerFile, 'ok\n');
  const cfg = nodesConfigWith(t, { nodes: {}, pull: { giveUpAfterFailures: 1, stateFile }, heartbeat: { okMarker: markerFile } });
  const { env } = setup(t);
  const server = await claimServer(t, [{ status: 503, body: { ok: false } }, { body: { ok: true, task: null, retryAfterSec: 0 } }]);
  const c = clock();
  const timers = fakeTimers();
  const watched = [];
  const daemon = startDaemon({
    env: { ...env, AGENT_MANAGER_CLAIM_URL: server.url, AGENT_MANAGER_NODES_CONFIG: cfg },
    deps: {
      now: c.now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, log: noLog,
      watch: (dir2, cb) => { watched.push(cb); return { close() {}, on() {} }; },
    },
  });
  t.after(() => daemon.stop());
  const readState = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null);
  let given = null;
  for (let i = 0; i < 100 && !(given && given.state === 'gave-up'); i += 1) { await pause(20); given = readState(); }
  assert.equal(given.state, 'gave-up');
  assert.ok(watched.length >= 1, 'the marker watcher is armed once the daemon has given up');
  for (const cb of watched) cb();
  let ok = null;
  for (let i = 0; i < 100 && !(ok && ok.state === 'ok'); i += 1) { await pause(20); ok = readState(); }
  assert.deepEqual(ok, { state: 'ok', since: given.since, lastFailureReason: null, failures: 0 });
});

test('with pull.stateFile unset, give-up and resume write no state file', async (t) => {
  const cfg = nodesConfigWith(t, { nodes: {}, pull: { giveUpAfterFailures: 1 } });
  const { env } = setup(t, { AGENT_MANAGER_CLAIM_URL: 'http://127.0.0.1:1/claim', AGENT_MANAGER_NODES_CONFIG: cfg });
  const state = makeState();
  const failing = { now: clock().now, log: noLog, fetch: async () => ({ ok: false, status: 503 }) };
  await pullOnce({ env, deps: failing, state });
  assert.equal(state.gaveUp, true);
  const healthy = { now: clock().now, log: noLog, ensureRepo: async () => {}, fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, task: null, retryAfterSec: 0 }) }) };
  await pullOnce({ env, deps: healthy, state, resume: true });
  assert.deepEqual(fs.readdirSync(path.dirname(cfg)), ['nodes.json']);
});
