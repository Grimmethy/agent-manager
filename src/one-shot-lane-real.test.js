'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The one-shot start through the REAL runner and the REAL scripts/local-worker.sh. Fake runners missed both faults of 2026-12-20: the tick claimed nothing
// (its claim list printed 'undefined'), and the start still answered ok. Everything lives in a temp folder; the model address is a stand-in that only this
// test answers, and systemctl and claude are stubs, so no real gateway or model can be reached.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-real-env-'));
for (const k of Object.keys(process.env)) if (k.startsWith('AGENT_MANAGER_')) delete process.env[k];
process.env.AGENT_MANAGER_REPO_ROOT = scratch;

const { startOneShotLane } = require('./one-shot-lane.js');

const WORKER = path.join(__dirname, '..', 'scripts', 'local-worker.sh');
const MODEL = 'claude-opus-5-5';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, ms = 60000) {
  const end = Date.now() + ms;
  while (!check()) { assert.ok(Date.now() < end, `timed out waiting for ${what}`); await sleep(100); }   // bounded test wait
}

// The stand-in gateway: lists the model; every model call waits until release() and then fails.
async function standIn(t) {
  const calls = [];
  const held = [];
  let released = false;
  const server = http.createServer((q, r) => {
    let body = '';
    q.on('data', (c) => { body += c; });
    q.on('end', () => {
      if (q.url === '/api/tags') { r.end(JSON.stringify({ models: [{ name: MODEL }] })); return; }
      const isCall = q.method === 'POST' && /generate|chat/.test(q.url);
      const fail = () => { r.statusCode = 500; r.end('stand-in: there is no model here'); };
      if (!isCall) { r.end('{"models":[],"version":"0"}'); return; }   // liveness and residency probes
      calls.push(body);
      if (released) fail(); else held.push(fail);
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const release = () => { released = true; for (const f of held.splice(0)) f(); };
  t.after(() => { release(); server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, calls, release };
}

// Two registered projects: the home one (where the caller runs) and the one that owns the escalated task.
function world(url, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-real-'));
  const d = (...p) => path.join(root, ...p);
  const domains = d('task-domains.json');
  for (const x of ['home-dir', 'logs', 'tmp', 'bin']) fs.mkdirSync(d(x), { recursive: true });
  fs.writeFileSync(domains, JSON.stringify({ default: { description: 'test' }, adhoc: { description: 'test' } }));
  const projects = ['home', 'other'].map((label) => {
    for (const s of ['pending', 'adhoc', 'review']) fs.mkdirSync(d(label, 'queue', s), { recursive: true });
    execFileSync('git', ['init', '-q', d(label)]);
    return { label, repoRoot: d(label), pipelineDir: d(label), domainsPath: domains, pool: true };
  });
  fs.writeFileSync(d('projects.json'), JSON.stringify(projects));
  fs.writeFileSync(d('lanes.json'), JSON.stringify([{ gpu: 'cloud', provider: 'cloud', ollamaUrl: url, model: 'claude-haiku-5-5' }]));
  fs.writeFileSync(d('mem.json'), '{"state": "ok"}');
  for (const c of ['systemctl', 'claude']) fs.writeFileSync(d('bin', c), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env = {
    PATH: `${d('bin')}:${process.env.PATH}`, HOME: d('home-dir'), MODEL_URL: d('model.example'), LOCAL_MODEL: 'none', AGENT_MANAGER_LOCAL_GPU: '3090',
    AGENT_MANAGER_REPO_ROOT: d('home'), AGENT_MANAGER_PIPELINE_DIR: d('home'), AGENT_MANAGER_DOMAINS_PATH: domains, AGENT_MANAGER_PROJECTS_PATH: d('projects.json'),
    AGENT_MANAGER_LANES_PATH: d('lanes.json'), AGENT_MANAGER_ONE_SHOT_DIR: d('once'), AGENT_MANAGER_DISABLED_WORKERS_DIR: d('switch'), AGENT_MANAGER_PINNED_LANES_DIR: d('pins'),
    AGENT_MANAGER_CRITICAL_STATE_DIR: d('critical'), AGENT_MANAGER_STATE_DIR: d('state'), AGENT_MANAGER_MEM_PRESSURE_MARKER: d('mem.json'),
    AGENT_MANAGER_COMFY_LEASE_PATH: d('lease.json'), AGENT_MANAGER_CLOUD_DIAL_PATH: d('dial.json'), HOME_LOGS: d('logs'), TEMP_DIR: d('tmp'), TMPDIR: d('tmp'),
    QUEUE_SNAPSHOT_FILE: d('tmp', 'snapshot.json'), ...extra,
  };
  const put = (project, stage, id, more = {}) => fs.writeFileSync(d(project, 'queue', stage, `${id}.json`),
    JSON.stringify({ id, title: id, domain: 'default', source: 'manual', history: [], promptContext: { rawText: 'stand-in task' }, ...more }));
  const list = (project, stage) => { try { return fs.readdirSync(d(project, 'queue', stage), { recursive: true }).filter((f) => f.endsWith('.json')).sort(); } catch { return []; } };
  const lanes = () => { try { return fs.readdirSync(d('once')); } catch { return []; } };
  const log = (laneId) => { try { return fs.readFileSync(d('logs', `local-worker-${laneId}.log`), 'utf8'); } catch { return ''; } };
  return { d, env, put, list, lanes, log };
}

const gateway = { gatewayUnitFor: () => 'stand-in.service', isGatewayActive: () => true, startGateway: () => ({ ok: true }), stopGateway: () => ({ ok: true }) };
const start = (w, taskId) => startOneShotLane({ taskId, model: MODEL, project: w.d('other'), env: w.env, deps: { gateway } });

test('the real tick claims exactly the pinned task on the named model, past everything else it could do, and its output is in the lane log', async (t) => {
  const model = await standIn(t);
  const w = world(model.url, { AGENT_MANAGER_LANE_DOES_REVIEW: 'true' });   // the overseer's environment has this on
  w.put('other', 'pending', 'wanted');
  w.put('other', 'pending', 'bystander', { premiumPriority: true });
  w.put('other', 'review', 'waiting-review', { status: 'needs-review' });
  w.put('home', 'pending', 'home-task');
  // a critical task in another project: an ordinary tick borrows one there first
  fs.mkdirSync(w.d('critical'), { recursive: true });
  fs.writeFileSync(w.d('critical', 'critical-state.json'), JSON.stringify({ type: 'task', id: 'home-task', setAt: new Date().toISOString(), setBy: 'test', project: w.d('home') }));
  const out = await start(w, 'wanted');
  assert.equal(out.started, true, `${out.reason}\n${w.log(out.laneId)}`);
  assert.deepEqual(w.list('other', 'drafting'), [path.join(out.laneId, 'wanted.json')]);
  await until(() => model.calls.length > 0, 'a model call');
  assert.match(model.calls[0], new RegExp(MODEL));
  assert.ok(fs.existsSync(w.d('home', 'instances', `${out.laneId}.json`)), 'the heartbeat is in the home instances dir');
  model.release();
  await until(() => w.lanes().length === 0 && !w.list('other', 'drafting').length, 'the lane to end');
  assert.match(w.log(out.laneId), /claimed .*wanted\.json/);
  assert.doesNotMatch(w.log(out.laneId), /critical task lives in another project/);
  assert.equal(fs.existsSync(w.d('state', 'task-sources-stamps')), false, 'a pin-only tick generates no tasks');
  assert.deepEqual(w.list('other', 'review'), ['waiting-review.json']);
  assert.deepEqual(w.list('home', 'pending'), ['home-task.json']);
  assert.ok(w.list('other', 'pending').includes('bystander.json'));
  assert.equal(fs.existsSync(w.d('home', 'instances', `${out.laneId}.json`)), false, 'the heartbeat leaves with the lane');
});

test('a real tick that takes nothing is reported as not started, the task is back unstamped and the lane log says why', async (t) => {
  const model = await standIn(t);
  const w = world(model.url);
  w.put('other', 'pending', 'wanted');
  fs.writeFileSync(w.d('mem.json'), '{"state": "critical", "reason": "stand-in"}');   // the tick yields and claims nothing
  const out = await start(w, 'wanted');
  assert.equal(out.started, false);
  assert.match(out.reason, /without taking the task/);
  await until(() => w.lanes().length === 0, 'the lane to be removed');
  assert.equal(JSON.parse(fs.readFileSync(w.d('other', 'queue', 'pending', 'wanted.json'), 'utf8')).pinnedWorker, undefined);
  assert.match(w.log(out.laneId), /yielding this tick/);
  assert.match(w.log(out.laneId), /removed: the tick ended without taking the task/);
  assert.equal(model.calls.length, 0);
});

test('a one-shot lane started by anything but its own runner claims nothing', async (t) => {
  const model = await standIn(t);
  const w = world(model.url);
  w.put('home', 'pending', 'home-task');
  for (const [args, pinOnly] of [[['worker-once5'], ''], [['worker-once5', '--once'], ''], [['worker-once5'], '1']]) {
    const env = { ...w.env, ...(pinOnly ? { LOCAL_WORKER_PIN_ONLY: pinOnly } : {}) };
    const child = spawn('bash', [WORKER, ...args], { env, stdio: ['ignore', 'ignore', 'pipe'], detached: true });
    let err = '';
    let code = null;
    child.stderr.on('data', (c) => { err += c; });
    child.on('exit', (c) => { code = c; });
    t.after(() => { if (code === null && child.pid > 1) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } } });
    await until(() => code !== null, `local-worker ${args.join(' ')} to stop`, 30000);
    assert.equal(code, 0);
    assert.match(err, /run only by its own runner/);
    assert.deepEqual(w.list('home', 'pending'), ['home-task.json']);
  }
});

test('the pin-only list has the same rows as every other list', (t) => {
  const w = world('http://127.0.0.1:1');
  w.put('home', 'pending', 'wanted', { premiumPriority: true });
  fs.mkdirSync(w.d('pins'), { recursive: true });
  fs.writeFileSync(w.d('pins', 'worker-once7.json'), JSON.stringify({ taskId: 'wanted', laneId: 'worker-once7', queueDir: w.d('home', 'queue') }));
  w.put('home', 'pending', 'wanted', { premiumPriority: true, pinnedWorker: 'worker-once7' });
  const cli = (...flags) => execFileSync(process.execPath, [path.join(__dirname, 'next-claimable-task.js'), w.d('home', 'queue', 'pending'), 'worker-once7', ...flags],
    { env: { ...w.env, LOCAL_WORKER_PIN_ONLY: '1' }, encoding: 'utf8' });
  assert.equal(cli('--with-premium'), 'wanted.json\t1\n');
  assert.equal(cli(), 'wanted.json\n');
});

test('a pipeline start is never given a one-shot lane to launch', () => {
  const w = world('http://127.0.0.1:1');
  fs.mkdirSync(w.d('once'), { recursive: true });
  fs.writeFileSync(w.d('once', 'worker-once9.json'), JSON.stringify({ gpu: 'cloud', ollamaUrl: 'http://127.0.0.1:2', model: MODEL }));
  const ids = execFileSync(process.execPath, [path.join(__dirname, 'lanes.js'), '--ids'], { env: w.env, encoding: 'utf8' }).split('\n');
  assert.ok(ids.includes('worker-cloud'), ids.join(' '));
  assert.ok(!ids.includes('worker-once9'), ids.join(' '));
});
