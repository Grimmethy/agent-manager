'use strict';
// FF-1: a cloud lane's endpoint takes no local GPU lock (turnLock), a local endpoint still serializes, and an unreadable lanes file keeps the lock.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLOUD_URL = 'http://127.0.0.1:7450';
const LOCAL_URL = 'http://127.0.0.1:1';

// Runs turnLock twice in a child process with gpu-arbiter mocked. mode 'serial' makes the mock queue its calls one after the other (a stand-in for the real
// flock); mode 'free' runs each call at once. Returns the order the two bodies started and ended, the arbiter classes taken, and each turn's settled outcome.
// failFirst makes the first body throw before it ends.
function runTwoTurns({ url, lanesPath, mode, failFirst = false }) {
  const dir = __dirname;
  const J = JSON.stringify;
  const script = `
    const path = require('node:path');
    const gp = require.resolve(path.join(${J(dir)}, 'gpu-arbiter.js'));
    const calls = [];
    let tail = Promise.resolve();
    const mode = ${J(mode)};
    require.cache[gp] = { id: gp, filename: gp, loaded: true, exports: { withGpu: (d, o, f) => {
      calls.push(o.cls);
      if (mode === 'serial') { const run = tail.then(() => f()); tail = run.catch(() => {}); return run; }
      return f();
    } } };
    const c = require(path.join(${J(dir)}, 'local-tool-client.js'));
    const order = [];
    const failFirst = ${J(failFirst)};
    const body = (i) => async () => { order.push('start' + i); if (failFirst && i === 1) throw new Error('boom' + i); await null; await null; order.push('end' + i); return i; };
    Promise.allSettled([c.turnLock('/nonexistent', body(1)), c.turnLock('/nonexistent', body(2))])
      .then((rs) => console.log(JSON.stringify({ order, calls, results: rs.map((x) => x.status === 'fulfilled' ? { ok: x.value } : { err: x.reason.message }) })));
  `;
  const env = { PATH: process.env.PATH, HOME: os.tmpdir(), AGENT_MANAGER_REPO_ROOT: os.tmpdir(), OLLAMA_URL: url, LOCAL_MODEL: 'ornith:35b', AGENT_MANAGER_LANES_PATH: lanesPath };
  const r = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

// Writes a lanes file holding one entry. The default entry is an enabled cloud-provider lane at CLOUD_URL.
function writeLanes(entry) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnlock-cloud-'));
  const file = path.join(dir, 'lanes.json');
  fs.writeFileSync(file, JSON.stringify([entry]));
  return file;
}

function cloudEntry(extra = {}) {
  return { gpu: 'cloud', provider: 'cloud', ollamaUrl: CLOUD_URL, model: 'claude-haiku-5-5', taskClasses: ['adhoc'], preempt: 'never', enabled: true, ...extra };
}

function writeCloudLanes() {
  return writeLanes(cloudEntry());
}

test('two turns on a cloud lane address run at the same time and take no local lock', () => {
  const r = runTwoTurns({ url: CLOUD_URL, lanesPath: writeCloudLanes(), mode: 'free' });
  assert.deepStrictEqual(r.calls, []);
  assert.ok(r.order.indexOf('start2') < r.order.indexOf('end1'), `bodies did not overlap: ${r.order.join(',')}`);
});

test('two turns on a local address run one after the other and take the draft lock', () => {
  const r = runTwoTurns({ url: LOCAL_URL, lanesPath: writeCloudLanes(), mode: 'serial' });
  assert.deepStrictEqual(r.calls, ['draft', 'draft']);
  assert.deepStrictEqual(r.order, ['start1', 'end1', 'start2', 'end2']);
});

test('a cloud address with an unreadable lanes file still takes the local lock', () => {
  const missing = path.join(os.tmpdir(), 'turnlock-missing-' + process.pid + '-' + Date.now(), 'lanes.json');
  const r = runTwoTurns({ url: CLOUD_URL, lanesPath: missing, mode: 'serial' });
  assert.deepStrictEqual(r.calls, ['draft', 'draft']);
  assert.deepStrictEqual(r.order, ['start1', 'end1', 'start2', 'end2']);
});

test('a cloud URL whose entry omits provider does not exempt the address and takes the draft lock', () => {
  const entry = cloudEntry();
  delete entry.provider;
  const r = runTwoTurns({ url: CLOUD_URL, lanesPath: writeLanes(entry), mode: 'serial' });
  assert.deepStrictEqual(r.calls, ['draft', 'draft']);
  assert.deepStrictEqual(r.order, ['start1', 'end1', 'start2', 'end2']);
});

test('a cloud URL whose entry has provider ollama does not exempt the address and takes the draft lock', () => {
  const r = runTwoTurns({ url: CLOUD_URL, lanesPath: writeLanes(cloudEntry({ provider: 'ollama' })), mode: 'serial' });
  assert.deepStrictEqual(r.calls, ['draft', 'draft']);
  assert.deepStrictEqual(r.order, ['start1', 'end1', 'start2', 'end2']);
});

test('a disabled cloud entry at the cloud URL does not exempt it and takes the draft lock', () => {
  const r = runTwoTurns({ url: CLOUD_URL, lanesPath: writeLanes(cloudEntry({ enabled: false })), mode: 'serial' });
  assert.deepStrictEqual(r.calls, ['draft', 'draft']);
  assert.deepStrictEqual(r.order, ['start1', 'end1', 'start2', 'end2']);
});

test('turnLock resolves to the body return value on the cloud path and the local path', () => {
  const cloud = runTwoTurns({ url: CLOUD_URL, lanesPath: writeCloudLanes(), mode: 'free' });
  assert.deepStrictEqual(cloud.results, [{ ok: 1 }, { ok: 2 }]);
  const local = runTwoTurns({ url: LOCAL_URL, lanesPath: writeCloudLanes(), mode: 'serial' });
  assert.deepStrictEqual(local.results, [{ ok: 1 }, { ok: 2 }]);
});

test('a throwing local body rejects only its own caller and the next queued turn still runs', () => {
  const r = runTwoTurns({ url: LOCAL_URL, lanesPath: writeCloudLanes(), mode: 'serial', failFirst: true });
  assert.deepStrictEqual(r.results, [{ err: 'boom1' }, { ok: 2 }]);
  assert.deepStrictEqual(r.order, ['start1', 'start2', 'end2']);
  assert.deepStrictEqual(r.calls, ['draft', 'draft']);
});
