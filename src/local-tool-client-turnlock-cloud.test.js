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
// flock); mode 'free' runs each call at once. Returns the order the two bodies started and ended, and the arbiter classes taken.
function runTwoTurns({ url, lanesPath, mode }) {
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
    const body = (i) => async () => { order.push('start' + i); await null; await null; order.push('end' + i); return i; };
    Promise.all([c.turnLock('/nonexistent', body(1)), c.turnLock('/nonexistent', body(2))])
      .then(() => console.log(JSON.stringify({ order, calls })));
  `;
  const env = { PATH: process.env.PATH, HOME: os.tmpdir(), AGENT_MANAGER_REPO_ROOT: os.tmpdir(), OLLAMA_URL: url, LOCAL_MODEL: 'ornith:35b', AGENT_MANAGER_LANES_PATH: lanesPath };
  const r = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

function writeCloudLanes() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnlock-cloud-'));
  const file = path.join(dir, 'lanes.json');
  fs.writeFileSync(file, JSON.stringify([{ gpu: 'cloud', provider: 'cloud', ollamaUrl: CLOUD_URL, model: 'claude-haiku-5-5', taskClasses: ['adhoc'], preempt: 'never', enabled: true }]));
  return file;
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
