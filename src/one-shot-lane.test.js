'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { startOneShotLane, cancelOneShotLane, runLane, spawnRunner, tickEnv, gatewayUrl, gatewayModels } = require('./one-shot-lane.js');
const { readPin } = require('./pinned-lane.js');
const { isSwitchedOff, setPause } = require('./worker-switch.js');
const { getLanes } = require('./lanes.js');
const { removeOneShotLane } = require('./one-shot-lane-entries.js');

// A temp world: one configured cloud lane, a fake gateway (no systemd), a queue. Nothing here touches the real machine.
function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-'));
  const d = (...p) => path.join(root, ...p);
  fs.mkdirSync(d('queue', 'pending'), { recursive: true });
  fs.writeFileSync(d('lanes.json'), JSON.stringify([{ gpu: 'cloud', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7999', model: 'claude-haiku-5-5' }]));
  const env = {
    HOME: root, AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_LANES_PATH: d('lanes.json'), AGENT_MANAGER_ONE_SHOT_DIR: d('once'),
    AGENT_MANAGER_DISABLED_WORKERS_DIR: d('switch'), AGENT_MANAGER_PINNED_LANES_DIR: d('pins'),
  };
  const gateway = { gatewayUnitFor: () => 'gw.service', isGatewayActive: () => true, startGateway: () => ({ ok: true }), stopGateway: () => ({ ok: true }) };
  const task = (id) => fs.writeFileSync(d('queue', 'pending', `${id}.json`), JSON.stringify({ id, title: id, history: [] }));
  const read = (stage, id) => JSON.parse(fs.readFileSync(d('queue', stage, `${id}.json`), 'utf8'));
  const laneIds = () => getLanes(env).filter((l) => l.oneShot).map((l) => l.id);
  return { d, env, gateway, task, read, laneIds, queueDir: d('queue') };
}

// A runner that claims its task the way the real tick does, or does nothing at all.
function runner(w, { claims = true, exited = false, log = [] } = {}) {
  return (laneId, env) => {
    log.push({ laneId, env });
    const pin = readPin(laneId, w.env);
    if (claims) {
      fs.mkdirSync(w.d('queue', 'drafting', laneId), { recursive: true });
      fs.renameSync(w.d('queue', 'pending', `${pin.taskId}.json`), w.d('queue', 'drafting', laneId, `${pin.taskId}.json`));
    }
    return { exited: () => exited, kill: () => log.push({ killed: laneId }) };
  };
}
function clock() { let t = 1000; return { now: () => t, sleep: async (ms) => { t += ms; } }; }
const start = (w, taskId, deps) => startOneShotLane({ taskId, model: 'claude-opus-5-5', queueDir: w.queueDir, env: w.env, deps: { gateway: w.gateway, listModels: async () => ['claude-opus-5-5'], ...clock(), ...deps } });

test('start: a new pin-only lane on the named model takes the task, while the configured lane is left alone', async () => {
  const w = world(); w.task('t1');
  const log = [];
  const out = await start(w, 't1', { spawnRunner: runner(w, { log }) });
  assert.equal(out.started, true);
  assert.match(out.laneId, /^worker-once\d+$/);
  assert.equal(log[0].env.LOCAL_MODEL, 'claude-opus-5-5');
  assert.equal(log[0].env.LOCAL_WORKER_PIN_ONLY, '1');
  assert.equal(log[0].env.AGENT_MANAGER_INSTANCE_ID, out.laneId);
  assert.equal(isSwitchedOff(out.laneId, w.env), false);
});

test('start: two calls give two lanes, with no limit', async () => {
  const w = world();
  const ids = [];
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) { w.task(id); ids.push((await start(w, id, { spawnRunner: runner(w) })).laneId); }
  assert.equal(new Set(ids).size, 7);
  assert.equal(w.laneIds().length, 7);
});

test('start: all other lanes busy still gives a new lane at once, and the busy lanes are left alone', async () => {
  const w = world();
  fs.writeFileSync(w.env.AGENT_MANAGER_LANES_PATH, JSON.stringify([
    { gpu: 'cloud', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7999', model: 'claude-haiku-5-5' },
    { gpu: 'cloudb', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7998', model: 'claude-haiku-5-5' },
    { gpu: 'cloudc', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:7997', model: 'claude-haiku-5-5' },
  ]));
  const busy = getLanes(w.env).filter((l) => !l.oneShot).map((l) => l.id);
  assert.ok(busy.length >= 3);
  for (const id of busy) {
    fs.mkdirSync(w.d('queue', 'drafting', id), { recursive: true });
    fs.writeFileSync(w.d('queue', 'drafting', id, `busy-${id}.json`), JSON.stringify({ id: `busy-${id}`, history: [] }));
  }
  w.task('t1');
  const out = await start(w, 't1', { spawnRunner: runner(w) });
  assert.equal(out.started, true);
  assert.match(out.laneId, /^worker-once\d+$/);
  assert.ok(!busy.includes(out.laneId));
  assert.ok(fs.existsSync(w.d('queue', 'drafting', out.laneId, 't1.json')));
  for (const id of busy) {
    assert.ok(fs.existsSync(w.d('queue', 'drafting', id, `busy-${id}.json`)));
    assert.equal(readPin(id, w.env), null);
  }
});

test('start: not drafting within 60 seconds undoes everything and the task is back, unstamped', async () => {
  const w = world(); w.task('t1');
  const log = [];
  const c = clock();
  const from = c.now();
  const before = w.read('pending', 't1');
  const out = await start(w, 't1', { ...c, spawnRunner: runner(w, { claims: false, log }) });
  assert.equal(out.started, false);
  assert.match(out.reason, /60 seconds/);
  // The task is unchanged: same state (pending) and same pinnedWorker as before the call; the lane entry is gone.
  assert.ok(fs.existsSync(w.d('queue', 'pending', 't1.json')));
  assert.equal(fs.existsSync(w.d('queue', 'drafting', out.laneId, 't1.json')), false);
  assert.equal(w.read('pending', 't1').pinnedWorker, before.pinnedWorker);
  assert.equal(fs.existsSync(w.d('once', `${out.laneId}.json`)), false);
  assert.ok(c.now() - from >= 60000);
  assert.ok(log.some((l) => l.killed === out.laneId));
  assert.equal(w.read('pending', 't1').pinnedWorker, undefined);
  assert.equal(readPin(out.laneId, w.env), null);
  assert.deepEqual(w.laneIds(), []);
  assert.equal(fs.existsSync(w.d('switch', out.laneId)), false);
});

test('start: a tick that ends without the task is refused at once', async () => {
  const w = world(); w.task('t1');
  const out = await start(w, 't1', { spawnRunner: runner(w, { claims: false, exited: true }) });
  assert.equal(out.started, false);
  assert.match(out.reason, /without taking the task/);
  assert.deepEqual(w.laneIds(), []);
});

test('start: a missing task, a paused machine and a machine with no cloud gateway are refused and leave nothing', async () => {
  const w = world();
  assert.match((await start(w, 'gone', { spawnRunner: runner(w) })).reason, /not in queue/);
  assert.deepEqual(w.laneIds(), []);
  w.task('t1');
  assert.match((await start(w, 't1', { gateway: { ...w.gateway, gatewayUnitFor: () => null } })).reason, /no cloud gateway on this machine serves claude-opus-5-5/);
  setPause('node', { reason: 'site busy' }, w.env);
  assert.match((await start(w, 't1', {})).reason, /paused/);
  assert.deepEqual(w.laneIds(), []);
});

test('cancel: the lane goes, a drafting task returns to pending; an unknown task is refused', async () => {
  const w = world(); w.task('t1');
  const out = await start(w, 't1', { spawnRunner: runner(w) });
  assert.deepEqual(cancelOneShotLane('t1', { env: w.env, gateway: w.gateway }), { cancelled: true, reason: null, laneId: out.laneId });
  assert.equal(w.read('pending', 't1').pinnedWorker, undefined);
  assert.deepEqual(w.laneIds(), []);
  assert.equal(cancelOneShotLane('t1', { env: w.env, gateway: w.gateway }).cancelled, false);
});

test('run: the lane is removed once its task has left it', async () => {
  const w = world(); w.task('t1');
  const out = await start(w, 't1', { spawnRunner: runner(w) });
  runLane(out.laneId, { env: w.env, gateway: w.gateway, tick: () => fs.rmSync(w.d('queue', 'drafting', out.laneId, 't1.json')) });
  assert.equal(readPin(out.laneId, w.env), null);
  assert.deepEqual(w.laneIds(), []);
  assert.equal(fs.existsSync(w.d('switch', out.laneId)), false);
});

test('run: a task the tick left drafting goes back to the queue, because nothing runs the lane after its one tick', async () => {
  const w = world(); w.task('t1');
  const out = await start(w, 't1', { spawnRunner: runner(w) });
  runLane(out.laneId, { env: w.env, gateway: w.gateway, tick: () => {} });
  assert.deepEqual(w.laneIds(), []);
  assert.equal(w.read('pending', 't1').pinnedWorker, undefined);
  assert.equal(fs.existsSync(w.d('queue', 'drafting', out.laneId, 't1.json')), false);
});

test('tickEnv: the project of the task decides where the tick works', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-project-'));
  fs.mkdirSync(path.join(root, 'repo')); fs.mkdirSync(path.join(root, 'pipe', 'queue'), { recursive: true });
  const projects = path.join(root, 'projects.json');
  fs.writeFileSync(projects, JSON.stringify([{ label: 'p', repoRoot: path.join(root, 'repo'), pipelineDir: path.join(root, 'pipe'), domainsPath: path.join(root, 'pipe', 'd.json') }]));
  const out = tickEnv({ id: 'worker-once1', env: {} }, path.join(root, 'repo'), { AGENT_MANAGER_PROJECTS_PATH: projects });
  assert.equal(out.AGENT_MANAGER_REPO_ROOT, path.join(root, 'repo'));
  assert.equal(out.AGENT_MANAGER_PIPELINE_DIR, path.join(root, 'pipe'));
});

test('the runner kill never signals a pid of 1 or less and targets its own group', () => {
  const r = spawnRunner('worker-once0', { ...process.env, AGENT_MANAGER_PINNED_LANES_DIR: '/nonexistent', AGENT_MANAGER_ONE_SHOT_DIR: '/nonexistent', AGENT_MANAGER_DISABLED_WORKERS_DIR: '/nonexistent', HOME: os.tmpdir(), HOME_LOGS: fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-log-')), PATH: '/nonexistent' });
  const seen = [];
  r.kill((pid) => seen.push(pid));
  assert.ok(seen.every((pid) => pid < -1));
});

test('command line: a refusal prints one JSON line and exits 1', () => {
  const w = world();
  const res = spawnSync(process.execPath, [path.join(__dirname, 'one-shot-lane.js'), 'cancel', 'nothing'], { env: { ...process.env, ...w.env }, encoding: 'utf8' });
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout.trim()).cancelled, false);
});

test('a lane that is not a one-shot lane is never removed: its switch marker stays, so it is not switched on by accident', () => {
  const w = world();
  fs.mkdirSync(w.d('switch'), { recursive: true });
  fs.writeFileSync(w.d('switch', 'worker-cloud'), '{}\n');
  assert.equal(removeOneShotLane('worker-cloud', { env: w.env }), false);
  assert.equal(isSwitchedOff('worker-cloud', w.env), true);
});

// Three cloud lanes on three gateways, for the choice of which one a new lane borrows.
function threeGateways(w) {
  fs.writeFileSync(w.d('lanes.json'), JSON.stringify([2, 3, 4].map((n) => ({ gpu: `cloud${n}`, provider: 'cloud', ollamaUrl: `http://127.0.0.1:790${n}`, model: 'claude-haiku-5-5' }))));
  fs.mkdirSync(w.d('units'), { recursive: true });
  w.env.AGENT_MANAGER_SYSTEMD_USER_DIR = w.d('units');
}
const url = (n) => `http://127.0.0.1:790${n}`;
const gatewaysUp = (...up) => ({ gatewayUnitFor: (l) => `gw-${l.id}.service`, isGatewayActive: (unit) => up.some((n) => unit === `gw-worker-cloud${n}.service`) });

test('gateway choice: a lane whose gateway unit is not installed is passed over for a running one', async () => {
  const w = world(); threeGateways(w);
  assert.equal(await gatewayUrl(w.env, gatewaysUp(3), 'm', async () => ['m']), url(3));
});

test('gateway choice: a running gateway that does not list the model or does not answer is passed over', async () => {
  const w = world(); threeGateways(w);
  const models = async (u) => { if (u === url(2)) throw new Error('down'); return u === url(3) ? ['other'] : ['m']; };
  assert.equal(await gatewayUrl(w.env, gatewaysUp(2, 3, 4), 'm', models), url(4));
  assert.equal(await gatewayUrl(w.env, gatewaysUp(3), 'm', models), null);
});

test('gateway choice: with none running, the first stopped gateway whose unit file is installed', async () => {
  const w = world(); threeGateways(w);
  fs.writeFileSync(w.d('units', 'gw-worker-cloud3.service'), '[Service]\n');
  assert.equal(await gatewayUrl(w.env, gatewaysUp(), 'm', async () => ['m']), url(3));
});

test('gatewayModels reads the names in /api/tags', async () => {
  const server = require('node:http').createServer((req, res) => res.end(JSON.stringify({ models: [{ name: 'a' }, { model: 'b' }] })));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { assert.deepEqual(await gatewayModels(`http://127.0.0.1:${server.address().port}`), ['a', 'b']); } finally { server.close(); }
});
