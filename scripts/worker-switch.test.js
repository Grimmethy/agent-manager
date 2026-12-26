'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The operator on/off switch (src/worker-switch.js) against the REAL scripts/local-worker.sh, in a sandbox in the style of scripts/local-worker-borrow.test.js:
// a throwaway project, a private HOME and instances dir, and an Ollama URL that refuses connections so nothing ever touches a model.
// Run: node --test scripts/worker-switch.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'local-worker.sh');
const SWITCH = path.join(__dirname, '..', 'src', 'worker-switch.js');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-switch-'));
  const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const A = mk('A'); mk('repoA'); mk('home'); const switchDir = mk('switches'); const instancesDir = mk('instances');
  for (const d of ['pending', 'adhoc', 'drafting', 'review', 'blocked', 'done']) mk('A', 'queue', d);
  fs.writeFileSync(path.join(A, 'task-domains.json'), '{}');
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ repoRoot: path.join(root, 'repoA'), pipelineDir: A, domainsPath: path.join(A, 'task-domains.json'), label: 'A' }]));
  const taskFile = path.join(A, 'queue', 'pending', 'waiting-task.json');
  fs.writeFileSync(taskFile, JSON.stringify({ id: 'waiting-task', domain: 'default', source: 'trouble_log', title: 't', promptContext: {} }));
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'),
    OLLAMA_URL: 'http://127.0.0.1:9', MODEL_URL: 'http://127.0.0.1:9', LOCAL_MODEL: 'x',
    AGENT_MANAGER_TASK_SOURCES: 'none-such',
    AGENT_MANAGER_PROJECTS_PATH: projectsPath,
    AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'),
    AGENT_MANAGER_REPO_ROOT: path.join(root, 'repoA'),
    AGENT_MANAGER_PIPELINE_DIR: A,
    AGENT_MANAGER_DOMAINS_PATH: path.join(A, 'task-domains.json'),
    AGENT_MANAGER_INSTANCES_DIR: instancesDir,
    AGENT_MANAGER_DISABLED_WORKERS_DIR: switchDir,
    AGENT_MANAGER_SWITCHED_OFF_PAUSE_S: '1',
    AGENT_MANAGER_ENDPOINT_PROBE: 'off',
    AGENT_MANAGER_POOL_BORROW: 'false',
  };
  const cli = (...args) => spawnSync(process.execPath, [SWITCH, ...args], { env, encoding: 'utf8' });
  return { root, A, env, instancesDir, taskFile, switchDir, cli, heartbeat: () => { try { return JSON.parse(fs.readFileSync(path.join(instancesDir, 'worker-x.json'), 'utf8')); } catch { return null; } } };
}

const waitFor = async (fn, ms = 60000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 250)); }
  return null;
};

function startDaemon(sb, logPath) {
  const log = fs.openSync(logPath, 'a');
  return spawn('bash', [SCRIPT, 'worker-x'], { detached: true, stdio: ['ignore', log, log], env: sb.env });
}
const killGroup = (child) => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };

test('a --once tick on a switched-off worker exits 0 quickly, claims nothing, heartbeats disabled and says so', () => {
  const sb = sandbox();
  assert.equal(sb.cli('disable', 'worker-x').status, 0);
  const r = spawnSync('bash', [SCRIPT, 'worker-x', '--once'], { encoding: 'utf8', timeout: 60000, env: sb.env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /\[worker-worker-x\] switched off by the operator \(Workers tab\) -- claiming nothing until it is switched back on\./);
  assert.equal(sb.heartbeat().status, 'disabled');
  assert.ok(fs.existsSync(sb.taskFile), 'the waiting task was not claimed');
  assert.deepEqual(fs.readdirSync(path.join(sb.A, 'queue', 'drafting')), []);
});

test('a daemon switched off keeps heartbeating disabled and claims nothing across several ticks, then claims once it is switched back on', async () => {
  const sb = sandbox();
  const logPath = path.join(sb.root, 'worker.log');
  assert.equal(sb.cli('disable', 'worker-x').status, 0);
  const child = startDaemon(sb, logPath);
  try {
    assert.ok(await waitFor(() => sb.heartbeat() && sb.heartbeat().status === 'disabled'), 'it reports disabled');
    await new Promise((r) => setTimeout(r, 3500));
    assert.equal(sb.heartbeat().status, 'disabled', 'still disabled after several ticks');
    assert.ok(fs.existsSync(sb.taskFile), 'nothing was claimed while off');
    assert.deepEqual(fs.readdirSync(path.join(sb.A, 'queue', 'drafting')), []);
    const log = fs.readFileSync(logPath, 'utf8');
    assert.equal((log.match(/switched off by the operator/g) || []).length, 1, 'the off line prints once, not every tick');
    assert.ok(!/claiming waiting-task/.test(log));

    assert.equal(sb.cli('enable', 'worker-x').status, 0);
    assert.ok(await waitFor(() => /switched back on after \d+ tick\(s\) off; resuming\./.test(fs.readFileSync(logPath, 'utf8'))), 'it says it is back on');
    assert.ok(await waitFor(() => /claiming waiting-task/.test(fs.readFileSync(logPath, 'utf8'))), 'it claims the waiting task once on');
    assert.notEqual(sb.heartbeat().status, 'disabled');
  } finally {
    killGroup(child);
  }
});

test('a worker that was never switched off claims normally (the guard is inert), and switching one worker off does not affect another id', async () => {
  const sb = sandbox();
  const logPath = path.join(sb.root, 'worker.log');
  assert.equal(sb.cli('disable', 'worker-other').status, 0);
  const child = startDaemon(sb, logPath);
  try {
    assert.ok(await waitFor(() => /claiming waiting-task/.test(fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '')), 'worker-x is unaffected by worker-other being off');
    assert.ok(!/switched off by the operator/.test(fs.readFileSync(logPath, 'utf8')));
  } finally {
    killGroup(child);
  }
});

test('a daemon switched off mid-flight claims nothing and exits 0', async () => {
  const sb = sandbox();
  const logPath = path.join(sb.root, 'worker.log');
  const child = startDaemon(sb, logPath);
  try {
    assert.ok(await waitFor(() => sb.heartbeat() && sb.heartbeat().status !== 'disabled'), 'it reports active initially');
    assert.equal(sb.cli('disable', 'worker-x').status, 0);
    await new Promise((r) => setTimeout(r, 2000));
    const log = fs.readFileSync(logPath, 'utf8');
    assert.ok(/switched off by the operator/.test(log), 'it reports the switch-off');
    assert.ok(fs.existsSync(sb.taskFile), 'the waiting task was not claimed');
    assert.deepEqual(fs.readdirSync(path.join(sb.A, 'queue', 'drafting')), []);
    assert.equal(sb.heartbeat().status, 'disabled', 'it reports disabled after the flip');
  } finally {
    killGroup(child);
  }
});

test('a broken switch never stalls a worker: with node unable to run the switch the worker is treated as on', () => {
  const sb = sandbox();
  const r = spawnSync('/bin/bash', ['-c', 'source "$1"; worker_switched_off worker-x; echo "exit=$?"', 'bash', path.join(__dirname, 'agent-manager-common.sh')], {
    encoding: 'utf8', env: { ...sb.env, PATH: '/nonexistent-bin' },
  });
  const code = Number((r.stdout.match(/exit=(\d+)/) || [])[1]);
  assert.ok(Number.isInteger(code) && code !== 0, `any failure to read the switch must be a non-zero exit (only 0 means switched off), got ${r.stdout}`);
});

// 2026-12-02 (carried by hand): a switched-off worker releases what is left in ITS drafting folder back to pending/ (it used to wait there until the
// worker was switched back on -- a normally-off cloud lane never was).
test('a switched-off worker releases its own drafting leftovers to pending/ with a history line, never overwriting a pending copy', () => {
  const sb = sandbox();
  const own = path.join(sb.A, 'queue', 'drafting', 'worker-x');
  const other = path.join(sb.A, 'queue', 'drafting', 'worker-y');
  fs.mkdirSync(own, { recursive: true }); fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(own, 'left-over.json'), JSON.stringify({ id: 'left-over', domain: 'default', source: 'trouble_log', title: 'l', history: [{ stage: 'draft-attempt' }] }));
  fs.writeFileSync(path.join(own, 'dup.json'), JSON.stringify({ id: 'dup', which: 'drafting' }));
  fs.writeFileSync(path.join(sb.A, 'queue', 'pending', 'dup.json'), JSON.stringify({ id: 'dup', which: 'pending' }));
  fs.writeFileSync(path.join(other, 'not-mine.json'), JSON.stringify({ id: 'not-mine' }));
  assert.equal(sb.cli('disable', 'worker-x').status, 0);
  const r = spawnSync('bash', [SCRIPT, 'worker-x', '--once'], { encoding: 'utf8', timeout: 60000, env: sb.env });
  assert.equal(r.status, 0, r.stderr);
  const released = JSON.parse(fs.readFileSync(path.join(sb.A, 'queue', 'pending', 'left-over.json'), 'utf8'));
  assert.equal(fs.existsSync(path.join(own, 'left-over.json')), false, 'moved out of drafting/');
  const last = released.history[released.history.length - 1];
  assert.equal(last.stage, 'requeued');
  assert.match(last.detail, /^released: lane switched off by the operator with this item left in its drafting folder -- no draft attempt recorded, not counted as a failure$/);
  assert.equal(released.history.filter((h) => h.stage === 'draft-attempt').length, 1, 'no draft attempt added');
  assert.match(r.stderr, /\[worker-worker-x\] lane switched off by the operator -- released leftover left-over\.json back to pending\//);
  assert.equal(JSON.parse(fs.readFileSync(path.join(sb.A, 'queue', 'pending', 'dup.json'), 'utf8')).which, 'pending', 'the pending copy is never overwritten');
  assert.equal(fs.existsSync(path.join(own, 'dup.json')), true, 'the duplicate stays in drafting/');
  assert.match(r.stderr, /dup\.json also exists in pending\/ -- left in drafting\//);
  assert.equal(fs.existsSync(path.join(other, 'not-mine.json')), true, "another worker's drafting folder is not touched");
  assert.ok(fs.existsSync(sb.taskFile), 'and the waiting task is still not claimed');
});

// 2026-12-19 (adhoc-wikilink-reads-inside-code-spans-and-fenced-blocks-as-links-so-validate-and-propose-counts-are-1797596588055): a finished draft (status needs-review, last
// history entry a succeeded draft-attempt) is NOT released back to pending when the lane is switched off -- it is shipped to review/ (or node-outbox/ for a node task) instead.
// An unfinished one still is. This is the class fix: release_drafting_leftovers_while_off now distinguishes "finished but not shipped" from "abandoned mid-draft".
test('a finished draft (status needs-review with succeeded attempt) is shipped to review/ not released to pending when the lane is switched off', () => {
  const sb = sandbox();
  const own = path.join(sb.A, 'queue', 'drafting', 'worker-x');
  fs.mkdirSync(own, { recursive: true });
  const finished = {
    id: 'finished-draft',
    domain: 'default',
    source: 'trouble_log',
    title: 'f',
    status: 'needs-review',
    history: [
      { stage: 'draft-attempt', at: '2026-12-19T10:00:00Z', succeeded: true, tiers: { 'local-agentic-write': 'implemented' } },
    ],
  };
  fs.writeFileSync(path.join(own, 'finished-draft.json'), JSON.stringify(finished));
  assert.equal(sb.cli('disable', 'worker-x').status, 0);
  const r = spawnSync('bash', [SCRIPT, 'worker-x', '--once'], { encoding: 'utf8', timeout: 60000, env: sb.env });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(sb.A, 'queue', 'review', 'finished-draft.json')), 'finished draft shipped to review/');
  assert.ok(!fs.existsSync(path.join(own, 'finished-draft.json')), 'no longer in drafting/');
  assert.ok(!fs.existsSync(path.join(sb.A, 'queue', 'pending', 'finished-draft.json')), 'not released to pending/');
  assert.match(r.stderr, /finished draft \(finished-draft\.json\) left in drafting\/ -- shipping to review\/ instead of releasing/);
  assert.ok(fs.existsSync(sb.taskFile), 'and the waiting task is still not claimed');
});

test('an unfinished draft (no succeeded attempt) is still released to pending when the lane is switched off', () => {
  const sb = sandbox();
  const own = path.join(sb.A, 'queue', 'drafting', 'worker-x');
  fs.mkdirSync(own, { recursive: true });
  const unfinished = {
    id: 'unfinished-draft',
    domain: 'default',
    source: 'trouble_log',
    title: 'u',
    status: 'drafting',
    history: [{ stage: 'draft-attempt', at: '2026-12-19T10:00:00Z', succeeded: false }],
  };
  fs.writeFileSync(path.join(own, 'unfinished-draft.json'), JSON.stringify(unfinished));
  assert.equal(sb.cli('disable', 'worker-x').status, 0);
  const r = spawnSync('bash', [SCRIPT, 'worker-x', '--once'], { encoding: 'utf8', timeout: 60000, env: sb.env });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(own, 'unfinished-draft.json')), 'moved out of drafting/');
  const released = JSON.parse(fs.readFileSync(path.join(sb.A, 'queue', 'pending', 'unfinished-draft.json'), 'utf8'));
  assert.equal(released.status, 'drafting');
  const last = released.history[released.history.length - 1];
  assert.equal(last.stage, 'requeued');
  assert.match(last.detail, /^released: lane switched off by the operator with this item left in its drafting folder -- no draft attempt recorded, not counted as a failure$/);
  assert.match(r.stderr, /\[worker-worker-x\] lane switched off by the operator -- released leftover unfinished-draft\.json back to pending\//);
  assert.ok(fs.existsSync(sb.taskFile), 'and the waiting task is still not claimed');
});

test('a finished draft with no history (status needs-review but no succeeded attempt) is still released to pending', () => {
  const sb = sandbox();
  const own = path.join(sb.A, 'queue', 'drafting', 'worker-x');
  fs.mkdirSync(own, { recursive: true });
  const noHistory = {
    id: 'no-history',
    domain: 'default',
    source: 'trouble_log',
    title: 'n',
    status: 'needs-review',
    history: [],
  };
  fs.writeFileSync(path.join(own, 'no-history.json'), JSON.stringify(noHistory));
  assert.equal(sb.cli('disable', 'worker-x').status, 0);
  const r = spawnSync('bash', [SCRIPT, 'worker-x', '--once'], { encoding: 'utf8', timeout: 60000, env: sb.env });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(sb.A, 'queue', 'pending', 'no-history.json')), 'released to pending/ (no succeeded attempt to protect)');
  assert.ok(!fs.existsSync(path.join(own, 'no-history.json')), 'moved out of drafting/');
  assert.match(r.stderr, /\[worker-worker-x\] lane switched off by the operator -- released leftover no-history\.json back to pending\//);
});

// Lane-scoped node pause (step 1): a node pause may name the lanes it holds (marker.lanes); without a list it holds every lane, as before.
test('node pause scoped to lanes holds only the listed lane', () => {
  const sb = sandbox();
  const WS = require(SWITCH);
  WS.setPause('node', { reason: 'scoped', source: 'operator', lanes: ['worker-a'] }, sb.env);
  assert.equal(WS.nodePauseHolds('worker-a', sb.env), true);
  assert.equal(WS.nodePauseHolds('worker-b', sb.env), false);
});

test('node pause without lanes holds every lane, as before', () => {
  const sb = sandbox();
  const WS = require(SWITCH);
  WS.setPause('node', { reason: 'all', source: 'operator' }, sb.env);
  assert.equal(WS.nodePauseHolds('worker-a', sb.env), true);
  assert.equal(WS.nodePauseHolds('worker-b', sb.env), true);
});

test('setPause throws when lanes is not a list of non-empty names', () => {
  const sb = sandbox();
  const WS = require(SWITCH);
  assert.throws(() => WS.setPause('node', { lanes: 'worker-a' }, sb.env), /invalid lanes/);
  assert.throws(() => WS.setPause('node', { lanes: ['worker-a', ''] }, sb.env), /invalid lanes/);
  assert.throws(() => WS.setPause('node', { lanes: ['worker-a', 3] }, sb.env), /invalid lanes/);
  assert.throws(() => WS.setPause('node', { lanes: [' '] }, sb.env), /invalid lanes/);
  assert.equal(WS.readPause('node', sb.env), null, 'no marker is written for an invalid lanes value');
});

test('lanes are trimmed and duplicates removed in the marker', () => {
  const sb = sandbox();
  const WS = require(SWITCH);
  const marker = WS.setPause('node', { lanes: [' worker-a ', 'worker-b', 'worker-a'] }, sb.env);
  assert.deepEqual(marker.lanes, ['worker-a', 'worker-b']);
  assert.deepEqual(WS.readPause('node', sb.env).lanes, ['worker-a', 'worker-b']);
});

test('a site-traffic node pause without lanes still lets a cloud lane work', () => {
  const sb = sandbox();
  const WS = require(SWITCH);
  WS.setPause('node', { source: 'site-traffic' }, sb.env);
  const deps = { laneById: (id) => (id === 'worker-cloud' ? { cloud: true } : { cloud: false }) };
  assert.equal(WS.nodePauseHolds('worker-cloud', sb.env, Date.now(), deps), false);
  assert.equal(WS.nodePauseHolds('worker-local', sb.env, Date.now(), deps), true);
});
