'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// premium-share.js: every Nth premium turn of a lane goes to another project while home has premium work.
// Run: node --test src/premium-share.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { decide, takeTurn, shareEvery } = require('./premium-share.js');

const SRC = __dirname;
const WORKER_SCRIPT = path.join(SRC, '..', 'scripts', 'local-worker.sh');

function tmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  test.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best-effort */ } });
  return dir;
}

function turns(n, opts) {
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(takeTurn(opts) ? 'borrow' : 'home');
  return out;
}

test('default share: home, home, borrow, and again', () => {
  const file = path.join(tmp('premium-share-'), 'state.json');
  assert.deepEqual(turns(6, { lane: 'worker-3090', every: 3, file, othersWaiting: () => true }),
    ['home', 'home', 'borrow', 'home', 'home', 'borrow']);
});

test('share 0 keeps every turn at home and never asks about other projects', () => {
  const file = path.join(tmp('premium-share-'), 'state.json');
  let asked = 0;
  assert.deepEqual(turns(5, { lane: 'worker-3090', every: 0, file, othersWaiting: () => { asked += 1; return true; } }),
    ['home', 'home', 'home', 'home', 'home']);
  assert.equal(asked, 0);
});

test('the counter is per lane', () => {
  const file = path.join(tmp('premium-share-'), 'state.json');
  const a = { lane: 'worker-3090', every: 3, file, othersWaiting: () => true };
  const b = { lane: 'worker-cloud', every: 3, file, othersWaiting: () => true };
  assert.deepEqual(turns(2, a), ['home', 'home']);
  assert.deepEqual(turns(2, b), ['home', 'home']);       // lane b starts its own count
  assert.equal(takeTurn(a), true);
  assert.equal(takeTurn(b), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).turns, { 'worker-3090': 0, 'worker-cloud': 0 });
});

test('no other project waiting: the turn stays home, and the first turn after one appears is shared', () => {
  const file = path.join(tmp('premium-share-'), 'state.json');
  let waiting = false;
  const opts = { lane: 'worker-3090', every: 3, file, othersWaiting: () => waiting };
  assert.deepEqual(turns(5, opts), ['home', 'home', 'home', 'home', 'home']);
  waiting = true;
  assert.deepEqual(turns(4, opts), ['borrow', 'home', 'home', 'borrow']);
});

test('other projects are only looked at when the turn is due', () => {
  const file = path.join(tmp('premium-share-'), 'state.json');
  let asked = 0;
  turns(3, { lane: 'worker-3090', every: 3, file, othersWaiting: () => { asked += 1; return true; } });
  assert.equal(asked, 1);
});

test('a failure while looking at other projects keeps the turn at home', () => {
  const file = path.join(tmp('premium-share-'), 'state.json');
  assert.deepEqual(turns(3, { lane: 'worker-3090', every: 3, file, othersWaiting: () => { throw new Error('unreadable'); } }),
    ['home', 'home', 'home']);
});

test('a shared turn writes one premium-share-turn event to the home pipeline history', () => {
  const dir = tmp('premium-share-');
  const home = path.join(dir, 'home-pipeline');
  fs.mkdirSync(home, { recursive: true });
  turns(3, { lane: 'worker-3090', every: 3, file: path.join(dir, 'state.json'), othersWaiting: () => true, homePipelineDir: home });
  const events = require('./pipeline-history.js').readPipelineHistory(home).filter((e) => e.type === 'premium-share-turn');
  assert.equal(events.length, 1);
  assert.equal(events[0].lane, 'worker-3090');
  assert.equal(events[0].every, 3);
});

test('decide is pure and shareEvery reads the environment', () => {
  assert.deepEqual(decide({ every: 3, count: 2, othersWaiting: true }), { share: true, count: 0 });
  assert.deepEqual(decide({ every: 3, count: 2, othersWaiting: false }), { share: false, count: 3 });
  assert.deepEqual(decide({ every: 3, count: 9, othersWaiting: false }), { share: false, count: 3 });
  assert.deepEqual(decide({ every: 1, count: 0, othersWaiting: true }), { share: true, count: 0 });
  assert.equal(shareEvery({}), 3);
  assert.equal(shareEvery({ AGENT_MANAGER_PREMIUM_SHARE_EVERY: '5' }), 5);
  assert.equal(shareEvery({ AGENT_MANAGER_PREMIUM_SHARE_EVERY: '0' }), 0);
  assert.equal(shareEvery({ AGENT_MANAGER_PREMIUM_SHARE_EVERY: 'lots' }), 3);
  assert.equal(shareEvery({ AGENT_MANAGER_PREMIUM_SHARE_EVERY: '-2' }), 3);
});

// ---- the command line, against real project folders: the 'is another project waiting' answer comes from pool-projects.js ----

function projects() {
  const root = tmp('premium-share-projects-');
  const mk = (name) => {
    const repoRoot = path.join(root, `${name}-repo`);
    const pipelineDir = path.join(root, `${name}-pipeline`);
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.mkdirSync(path.join(pipelineDir, 'queue', 'pending'), { recursive: true });
    return { label: name, repoRoot, pipelineDir, pool: true };
  };
  const home = mk('home');
  const other = mk('other');
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([home, other]));
  const env = {
    ...process.env,
    AGENT_MANAGER_PROJECTS_PATH: projectsPath,
    AGENT_MANAGER_REPO_ROOT: home.repoRoot,
    AGENT_MANAGER_PIPELINE_DIR: home.pipelineDir,
    AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'),
    AGENT_MANAGER_PREMIUM_SHARE_STATE_PATH: path.join(root, 'premium-share.json'),
    AGENT_MANAGER_QUEUE_CACHE_DIR: path.join(root, 'cache'),
  };
  delete env.AGENT_MANAGER_PREMIUM_SHARE_EVERY;
  delete env.AGENT_MANAGER_PREMIUM_REACH;
  const addPremium = (project, id) => fs.writeFileSync(path.join(project.pipelineDir, 'queue', 'pending', `${id}.json`),
    JSON.stringify({ id, premiumPriority: true, status: 'pending' }));
  const cli = (args, extra = {}) => spawnSync(process.execPath, args, { env: { ...env, ...extra }, encoding: 'utf8' });
  const turn = (extra) => cli([path.join(SRC, 'premium-share.js'), '--turn', home.pipelineDir, 'worker-3090'], extra).status;
  return { home, other, env, addPremium, cli, turn };
}

test('command line: exit 1, 1, 0 when another project holds a premium task', () => {
  const p = projects();
  p.addPremium(p.other, 'adhoc-premium-elsewhere');
  assert.deepEqual([p.turn(), p.turn(), p.turn()], [1, 1, 0]);
});

test('command line: no premium task elsewhere keeps every turn at home', () => {
  const p = projects();
  assert.deepEqual([p.turn(), p.turn(), p.turn(), p.turn()], [1, 1, 1, 1]);
});

test('command line: a project in backoff for this lane does not count as waiting', () => {
  const p = projects();
  p.addPremium(p.other, 'adhoc-premium-elsewhere');
  const marked = p.cli([path.join(SRC, 'pool-projects.js'), '--mark-premium-empty', p.other.pipelineDir, 'worker', 'worker-3090']);
  assert.equal(marked.status, 0, marked.stderr);
  assert.deepEqual([p.turn(), p.turn(), p.turn()], [1, 1, 1]);
});

test('command line: AGENT_MANAGER_PREMIUM_SHARE_EVERY=0 keeps every turn at home', () => {
  const p = projects();
  p.addPremium(p.other, 'adhoc-premium-elsewhere');
  const off = { AGENT_MANAGER_PREMIUM_SHARE_EVERY: '0' };
  assert.deepEqual([p.turn(off), p.turn(off), p.turn(off), p.turn(off)], [1, 1, 1, 1]);
});

test('command line: wrong usage exits 2', () => {
  const p = projects();
  assert.equal(p.cli([path.join(SRC, 'premium-share.js')]).status, 2);
});

// ---- the worker script: borrow_premium_from_projects, cut out of scripts/local-worker.sh and run with a stub borrowed tick ----

function workerFunction() {
  const lines = fs.readFileSync(WORKER_SCRIPT, 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith('borrow_premium_from_projects() {'));
  assert.ok(start >= 0, 'borrow_premium_from_projects not found in scripts/local-worker.sh');
  const end = lines.findIndex((l, i) => i > start && l === '}');
  return lines.slice(start, end + 1).join('\n');
}

function runWorkerTicks(p, count, extra = {}) {
  const dir = tmp('premium-share-worker-');
  fs.writeFileSync(path.join(dir, 'local-worker.sh'), '#!/usr/bin/env bash\nexit 10\n');     // a borrowed premium tick that did work
  const script = [
    'set -u',
    `PACKAGE_SRC_DIR=${JSON.stringify(SRC)}`,
    `SCRIPT_DIR=${JSON.stringify(dir)}`,
    `PIPELINE_DIR=${JSON.stringify(p.home.pipelineDir)}`,
    `INSTANCES_DIR=${JSON.stringify(path.join(dir, 'instances'))}`,
    `LOG_FILE=${JSON.stringify(path.join(dir, 'worker.log'))}`,
    'INSTANCE_ID=worker-3090',
    'did_work=false; TICK_HAD_INFRA_FAILURE=false',
    workerFunction(),
    `for i in $(seq 1 ${count}); do if borrow_premium_from_projects; then echo "tick $i: borrowed"; else echo "tick $i: home"; fi; done`,
  ].join('\n');
  const run = spawnSync('bash', ['-c', script], { env: { ...p.env, ...extra }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.split('\n').filter(Boolean);
}

test('worker script: with premium work at home and elsewhere, the third tick borrows a premium tick', () => {
  const p = projects();
  p.addPremium(p.home, 'adhoc-premium-at-home');
  p.addPremium(p.other, 'adhoc-premium-elsewhere');
  const out = runWorkerTicks(p, 3);
  assert.deepEqual(out.filter((l) => l.startsWith('tick ')), ['tick 1: home', 'tick 2: home', 'tick 3: borrowed']);
  const borrowLines = out.filter((l) => l.includes('borrowing a PREMIUM tick'));
  assert.equal(borrowLines.length, 1);
  assert.match(borrowLines[0], /shared premium turn/);
  assert.ok(borrowLines[0].endsWith(p.other.pipelineDir));
});

test('worker script: the share switched off never borrows while home has premium work', () => {
  const p = projects();
  p.addPremium(p.home, 'adhoc-premium-at-home');
  p.addPremium(p.other, 'adhoc-premium-elsewhere');
  const out = runWorkerTicks(p, 4, { AGENT_MANAGER_PREMIUM_SHARE_EVERY: '0' });
  assert.deepEqual(out, ['tick 1: home', 'tick 2: home', 'tick 3: home', 'tick 4: home']);
});

test('worker script: home without premium work borrows on every tick, as before', () => {
  const p = projects();
  p.addPremium(p.other, 'adhoc-premium-elsewhere');
  const out = runWorkerTicks(p, 2);
  assert.deepEqual(out.filter((l) => l.startsWith('tick ')), ['tick 1: borrowed', 'tick 2: borrowed']);
  const borrowLines = out.filter((l) => l.includes('borrowing a PREMIUM tick'));
  assert.equal(borrowLines.length, 2);
  assert.match(borrowLines[0], /home has no premium work/);
});
