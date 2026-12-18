'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Every effect here is a fake: a fake nvidia-smi result, fake kernel lines, a fake lanes list, a fake pid directory, a fake child lister and kill, a fake model unload and a fake task filer.
// No test starts or signals a real process, reaches a model server (port 11434 included), or touches a real GPU or queue.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const g = require('./gpu-failure.js');
const { isDisabled, listDisabled } = require('./worker-switch.js');
const { switchMessage } = require('./worker-switch-message.js');

const LOCAL = 'http://localhost:11434';
const lanes = [
  { id: 'worker-3090', gpu: '3090', local: true, env: {}, model: 'ornith:35b', reviewer: true, reviewerId: 'reviewer' },
  { id: 'worker-p40', gpu: 'p40', local: false, env: { OLLAMA_URL: 'http://192.168.122.29:11434', LOCAL_MODEL: 'ornith:35b' }, model: 'ornith:35b', reviewer: true, reviewerId: 'reviewer-p40' },
  { id: 'worker-cloud', gpu: 'cloud', local: false, cloud: true, provider: 'cloud', env: { OLLAMA_URL: 'http://127.0.0.1:7450' }, model: 'claude-haiku-5-5' },
];

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-failure-test-'));
  const env = {
    HOME: root,
    AGENT_MANAGER_GPU_FAILED_DIR: path.join(root, 'gpu-failed'),
    AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(root, 'disabled'),
    AGENT_MANAGER_PIDS_DIR: path.join(root, 'pids'),
  };
  fs.mkdirSync(env.AGENT_MANAGER_PIDS_DIR, { recursive: true });
  return { root, env };
}

function fakes(env, over = {}) {
  const calls = { kill: [], unload: [], task: [], log: [] };
  const deps = {
    env, lanes, localDevice: g.deviceKey(LOCAL),
    now: () => new Date('2026-12-17T18:58:00.000Z'),
    listChildren: (pid) => (pid === 4242 ? [5001, 5002, 1, process.pid, 4242] : pid === 4343 ? [6001] : []),
    kill: (pid, sig) => { calls.kill.push([pid, sig]); },
    unloadLane: async (id, o) => { calls.unload.push([id, o.lanes[0].env.OLLAMA_URL]); return true; },
    fileTask: (device, reason, since) => { calls.task.push([device, reason, since]); return { filed: true }; },
    pidAlive: () => false,
    log: (m) => calls.log.push(m),
    ...over,
  };
  return { deps, calls };
}

test('kernelFailure: Xid 79, Xid 154 with a reboot required and the plain text are failures; other NVRM and other kernel lines are not', () => {
  assert.match(g.kernelFailure('kernel: NVRM: Xid (PCI:0000:01:00): 79, pid=1, GPU has fallen off the bus.'), /Xid 79/);
  assert.match(g.kernelFailure('NVRM: GPU 0000:01:00.0: GPU has fallen off the bus.'), /Xid 79/);
  assert.match(g.kernelFailure('NVRM: Xid (PCI:0000:01:00): 154, GPU recovery action changed from 0x0 (None) to 0x2 (Node Reboot Required)'), /Xid 154/);
  assert.equal(g.kernelFailure('NVRM: Xid (PCI:0000:01:00): 154, GPU recovery action changed from 0x2 (Node Reboot Required) to 0x0 (None)'.replace('Reboot Required', 'Reset')), null);
  assert.equal(g.kernelFailure('NVRM: Xid (PCI:0000:01:00): 13, Graphics Exception'), null);
  assert.equal(g.kernelFailure('usb 1-1: fallen off the bus'), null, 'not an NVRM line');
  assert.equal(g.kernelFailure(''), null);
});

test('probeFailure: nvidia-smi that cannot open the device is a failure; a healthy answer and a missing nvidia-smi are not', () => {
  assert.match(g.probeFailure({ status: 255, stdout: '', stderr: 'Unable to determine the device handle for GPU0000:01:00.0: Unknown Error' }), /device handle/);
  assert.match(g.probeFailure({ status: 9, stdout: '', stderr: '' }), /exited 9/);
  assert.match(g.probeFailure({ status: 0, stdout: 'No devices were found', stderr: '' }), /No devices/);
  assert.equal(g.probeFailure({ status: 0, stdout: '20000\n', stderr: '' }), null);
  assert.equal(g.probeFailure({ error: Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' }) }), null, 'a CPU-only box is not a failed GPU');
  assert.match(g.probeFailure({ error: new Error('killed by SIGTERM') }), /could not run/);
});

test('lanesOnDevice: the host lane and the plain reviewer belong to the local device; the P40 lane, its reviewer and the cloud lane do not', () => {
  const local = g.lanesOnDevice(g.deviceKey(LOCAL), lanes, {});
  assert.deepEqual(local.workers.map((w) => w.id), ['worker-3090']);
  assert.deepEqual(local.reviewers, [{ id: 'reviewer', pidFile: 'review-runner.pid' }]);
  const vm = g.lanesOnDevice(g.deviceKey('http://192.168.122.29:11434'), lanes, {});
  assert.deepEqual(vm.workers.map((w) => w.id), ['worker-p40']);
  assert.deepEqual(vm.reviewers, [{ id: 'reviewer-p40', pidFile: 'review-runner-p40.pid' }]);
  assert.equal(g.lanesOnDevice('anything:1', lanes, {}).workers.length, 0);
  assert.equal(g.deviceKey('http://127.0.0.1:11434/'), g.deviceKey(LOCAL), 'localhost spellings are one device');
});

test('stopChildren never signals pid 1, this process, a negative pid, the daemon itself or a non-number', () => {
  const sent = [];
  const kill = (p, s) => sent.push([p, s]);
  const self = 424242;   // not this process's pid: inside the test box this process may itself be pid 1
  assert.deepEqual(g.stopChildren(1, { listChildren: () => [7], kill, self }), []);
  assert.deepEqual(g.stopChildren(-1, { listChildren: () => [7], kill, self }), []);
  assert.deepEqual(g.stopChildren(null, { listChildren: () => [7], kill, self }), []);
  assert.deepEqual(g.stopChildren(self, { listChildren: () => [7], kill, self }), []);
  assert.deepEqual(g.stopChildren(900, { listChildren: () => [1, 0, -5, 'x', 900, self, 901], kill, self }), [901]);
  assert.deepEqual(sent, [[901, 'SIGTERM']]);
});

test('respond: switches off the lanes on the device with a reason, stops only their children, unloads, files a task, and writes the visible state', async () => {
  const { root, env } = sandbox();
  fs.writeFileSync(path.join(env.AGENT_MANAGER_PIDS_DIR, 'worker-3090.pid'), '4242\n');
  fs.writeFileSync(path.join(env.AGENT_MANAGER_PIDS_DIR, 'review-runner.pid'), '4343\n');
  fs.writeFileSync(path.join(env.AGENT_MANAGER_PIDS_DIR, 'worker-p40.pid'), '9999\n');
  const { deps, calls } = fakes(env);
  const r = await g.respond({ device: g.deviceKey(LOCAL), reason: 'kernel: NVRM Xid 79 GPU has fallen off the bus', source: 'kernel-log' }, deps);
  assert.equal(r.already, false);
  assert.deepEqual(listDisabled(env), ['worker-3090'], 'only the lane on the failed device is switched off');
  assert.equal(isDisabled('worker-p40', env), false);
  assert.match(switchMessage('worker-3090', env), /^GPU failed since \d\d:\d\d: kernel: NVRM Xid 79 GPU has fallen off the bus -- claiming nothing until the owner switches it back on\.$/);
  assert.deepEqual(calls.kill, [[5001, 'SIGTERM'], [5002, 'SIGTERM'], [6001, 'SIGTERM']], 'the lane children and the reviewer child, nothing else, never the pid-file pid itself');
  assert.deepEqual(calls.unload, [['worker-3090', LOCAL]]);
  assert.equal(calls.task.length, 1);
  const state = JSON.parse(fs.readFileSync(g.stateFile(g.deviceKey(LOCAL), env), 'utf8'));
  assert.equal(state.since, '2026-12-17T18:58:00.000Z');
  assert.match(state.reason, /Xid 79/);
  assert.deepEqual(state.steps.markers, ['worker-3090']);
  assert.ok(state.completedAt);
  assert.equal(g.isFailed(LOCAL, env), true);
  assert.equal(g.isFailed('http://192.168.122.29:11434', env), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('respond runs once: a second event for the same device (Xid 154 after Xid 79) does nothing', async () => {
  const { root, env } = sandbox();
  const { deps, calls } = fakes(env);
  await g.respond({ device: g.deviceKey(LOCAL), reason: 'first', source: 'kernel-log' }, deps);
  const kills = calls.kill.length;
  const again = await g.respond({ device: g.deviceKey(LOCAL), reason: 'second', source: 'kernel-log' }, deps);
  assert.equal(again.already, true);
  assert.equal(calls.unload.length, 1);
  assert.equal(calls.task.length, 1);
  assert.equal(calls.kill.length, kills);
  assert.match(JSON.parse(fs.readFileSync(g.stateFile(g.deviceKey(LOCAL), env), 'utf8')).reason, /first/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('respond resumes a response whose process died before it finished, and leaves a running or finished one alone', async () => {
  const { root, env } = sandbox();
  fs.mkdirSync(env.AGENT_MANAGER_GPU_FAILED_DIR, { recursive: true });
  const file = g.stateFile(g.deviceKey(LOCAL), env);
  fs.writeFileSync(file, JSON.stringify({ device: g.deviceKey(LOCAL), reason: 'died half way', since: '2026-12-17T18:50:00.000Z', handlerPid: 777, steps: {} }));
  const alive = fakes(env, { pidAlive: () => true });
  assert.equal((await g.respond({ device: g.deviceKey(LOCAL), reason: 'again' }, alive.deps)).already, true, 'its handler is still running');
  assert.equal(alive.calls.unload.length, 0);
  const dead = fakes(env, { pidAlive: () => false });
  const r = await g.respond({ device: g.deviceKey(LOCAL), reason: 'again' }, dead.deps);
  assert.equal(r.already, false);
  assert.equal(dead.calls.unload.length, 1);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(state.since, '2026-12-17T18:50:00.000Z', 'the original time is kept');
  assert.ok(state.completedAt);
  fs.rmSync(root, { recursive: true, force: true });
});

test('respond: a step that throws is recorded and does not stop the later steps', async () => {
  const { root, env } = sandbox();
  const { deps, calls } = fakes(env, { unloadLane: async () => { throw new Error('model server is down'); } });
  const r = await g.respond({ device: g.deviceKey(LOCAL), reason: 'x' }, deps);
  assert.match(r.state.steps.unload.error, /model server is down/);
  assert.equal(calls.task.length, 1, 'the task is still filed');
  assert.deepEqual(listDisabled(env), ['worker-3090'], 'the marker came first');
  fs.rmSync(root, { recursive: true, force: true });
});

test('reportCall: a lane call that could not connect AND an nvidia-smi that fails responds; a healthy nvidia-smi, a bad answer or a remote device do not', async () => {
  const { root, env } = sandbox();
  const bad = { status: 255, stdout: '', stderr: 'Unable to determine the device handle' };
  const good = { status: 0, stdout: '22000\n', stderr: '' };
  let f = fakes(env, { runSmi: () => good });
  assert.equal((await g.reportCall({ endpoint: LOCAL, reason: 'connect ECONNREFUSED 127.0.0.1:11434' }, f.deps)).acted, false);
  assert.equal(g.isFailed(LOCAL, env), false, 'the server is down but the GPU opens: not a failed GPU');
  f = fakes(env, { runSmi: () => bad });
  assert.equal((await g.reportCall({ endpoint: LOCAL, reason: 'model qwen not found (404)' }, f.deps)).acted, false);
  assert.equal((await g.reportCall({ endpoint: 'http://192.168.122.29:11434', reason: 'connect ECONNREFUSED' }, f.deps)).acted, false);
  assert.equal(f.calls.unload.length, 0);
  const r = await g.reportCall({ endpoint: LOCAL, reason: 'connect ECONNREFUSED 127.0.0.1:11434' }, f.deps);
  assert.equal(r.acted, true);
  assert.match(r.state.reason, /device handle.*ECONNREFUSED/);
  assert.equal((await g.reportCall({ endpoint: LOCAL, reason: 'connect ECONNREFUSED' }, f.deps)).acted, false, 'already marked');
  fs.rmSync(root, { recursive: true, force: true });
});

test('watchKernel responds to a kernel Xid line and ignores every other line', async () => {
  const { root, env } = sandbox();
  const { deps, calls } = fakes(env);
  await g.watchKernel(['usb 1-1: new device', 'NVRM: Xid (PCI:0000:01:00): 13, graphics', 'NVRM: Xid (PCI:0000:01:00): 79, pid=1, GPU has fallen off the bus.', 'NVRM: Xid (PCI:0000:01:00): 154, (Node Reboot Required)'], deps);
  assert.equal(calls.unload.length, 1, 'once, although two failure lines arrived');
  assert.match(JSON.parse(fs.readFileSync(g.stateFile(g.deviceKey(LOCAL), env), 'utf8')).source, /kernel-log/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('clearForLane: the owner switching a lane on removes the failed mark of its device only', async () => {
  const { root, env } = sandbox();
  const { deps } = fakes(env);
  await g.respond({ device: g.deviceKey(LOCAL), reason: 'x' }, deps);
  await g.respond({ device: g.deviceKey('http://192.168.122.29:11434'), reason: 'y' }, deps);
  assert.equal(g.clearForLane('worker-cloud', env, lanes), false);
  assert.equal(g.clearForLane('worker-3090', env, lanes), true);
  assert.equal(g.isFailed(LOCAL, env), false);
  assert.equal(g.isFailed('http://192.168.122.29:11434', env), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the worker-switch enable command clears the failed mark and never switches anything on by itself', async () => {
  const { root, env } = sandbox();
  const { deps } = fakes(env);
  await g.respond({ device: g.deviceKey(LOCAL), reason: 'x' }, deps);
  assert.equal(isDisabled('worker-3090', env), true, 'switched off by the response, and no later step switches it on');
  const cliEnv = { ...process.env, ...env, AGENT_MANAGER_LANES_PATH: path.join(root, 'none.json'), AGENT_MANAGER_LOCAL_GPU: '3090' };
  const r = spawnSync(process.execPath, [path.join(__dirname, 'worker-switch.js'), 'enable', 'worker-3090'], { env: cliEnv, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(isDisabled('worker-3090', env), false);
  assert.equal(g.isFailed(LOCAL, env), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('openTaskExists reads the open queue folders by the slug of the title; realFileTask files once into the pipeline dir it is given', () => {
  const { root, env } = sandbox();
  const pipe = path.join(root, 'pipe');
  fs.mkdirSync(path.join(pipe, 'queue', 'adhoc'), { recursive: true });
  fs.writeFileSync(path.join(pipe, 'task-domains.json'), JSON.stringify({ default: {}, adhoc: {} }));
  const dev = g.deviceKey(LOCAL);
  assert.equal(g.openTaskExists(dev, pipe), false);
  const e = { ...process.env, ...env, AGENT_MANAGER_PIPELINE_DIR: pipe, AGENT_MANAGER_DOMAINS_PATH: path.join(pipe, 'task-domains.json'), AGENT_MANAGER_REPO_ROOT: root };
  const keep = { ...process.env };
  Object.assign(process.env, e);
  try {
    const first = g.realFileTask(dev, 'Xid 79', '2026-12-17T18:58:00.000Z', e);
    assert.equal(first.filed, true, first.note);
    const second = g.realFileTask(dev, 'Xid 79', '2026-12-17T18:58:00.000Z', e);
    assert.equal(second.filed, false);
    assert.match(second.note, /already open/);
  } finally {
    for (const k of Object.keys(e)) { if (k in keep) process.env[k] = keep[k]; else delete process.env[k]; }
  }
  const names = fs.readdirSync(path.join(pipe, 'queue', 'adhoc'));
  assert.equal(names.length, 1);
  const rec = JSON.parse(fs.readFileSync(path.join(pipe, 'queue', 'adhoc', names[0]), 'utf8'));
  assert.equal(rec.premiumPriority, true);
  assert.equal(rec.kind, 'friction');
  assert.equal(g.openTaskExists(dev, pipe), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CLI report with a fake failing nvidia-smi writes the marker and the state; is-failed answers 0; a lane then claims nothing (is-disabled 0)', () => {
  const { root, env } = sandbox();
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'nvidia-smi'), '#!/bin/sh\necho "Unable to determine the device handle for GPU0000:01:00.0: Unknown Error" >&2\nexit 255\n', { mode: 0o755 });
  const pipe = path.join(root, 'pipe');
  fs.mkdirSync(path.join(pipe, 'queue', 'adhoc'), { recursive: true });
  fs.writeFileSync(path.join(pipe, 'task-domains.json'), JSON.stringify({ default: {}, adhoc: {} }));
  const cliEnv = {
    ...process.env, ...env, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    NODE_TEST_CONTEXT: 'child', AGENT_MANAGER_LANES_PATH: path.join(root, 'none.json'), AGENT_MANAGER_LOCAL_GPU: '3090',
    AGENT_MANAGER_PIPELINE_DIR: pipe, AGENT_MANAGER_DOMAINS_PATH: path.join(pipe, 'task-domains.json'), AGENT_MANAGER_REPO_ROOT: root,
  };
  delete cliEnv.OLLAMA_URL;
  const run = (...a) => spawnSync(process.execPath, [path.join(__dirname, 'gpu-failure.js'), ...a], { env: cliEnv, encoding: 'utf8' });
  assert.equal(run('is-failed', LOCAL).status, 1);
  const r = run('report', '--endpoint', LOCAL, '--reason', 'connect ECONNREFUSED 127.0.0.1:11434');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(run('is-failed', LOCAL).status, 0);
  const sw = spawnSync(process.execPath, [path.join(__dirname, 'worker-switch.js'), 'is-disabled', 'worker-3090'], { env: cliEnv });
  assert.equal(sw.status, 0, 'the lane marker is written');
  const state = JSON.parse(fs.readFileSync(g.stateFile(g.deviceKey(LOCAL), env), 'utf8'));
  assert.match(state.reason, /device handle/);
  assert.equal(state.steps.unload['worker-3090'], false, 'the real model call is refused inside a test run');
  assert.equal(fs.readdirSync(path.join(pipe, 'queue', 'adhoc')).length, 1, 'one task, in the temporary pipeline');
  assert.equal(run('report', '--endpoint', LOCAL, '--reason', 'connect ECONNREFUSED').status, 0);
  assert.equal(fs.readdirSync(path.join(pipe, 'queue', 'adhoc')).length, 1, 'no second task');
  fs.rmSync(root, { recursive: true, force: true });
});

test('gpu_failed_for (the shell function a review daemon asks every tick) follows the state file', () => {
  const { root, env } = sandbox();
  const common = path.join(__dirname, '..', 'scripts', 'agent-manager-common.sh');
  const ask = () => spawnSync('bash', ['-c', `source "${common}" 2>/dev/null; gpu_failed_for "${LOCAL}"`], { env: { ...process.env, ...env }, encoding: 'utf8' }).status;
  assert.equal(ask(), 1);
  fs.mkdirSync(env.AGENT_MANAGER_GPU_FAILED_DIR, { recursive: true });
  fs.writeFileSync(g.stateFile(g.deviceKey(LOCAL), env), '{}');
  assert.equal(ask(), 0);
  fs.rmSync(root, { recursive: true, force: true });
});

// The review daemon's tick, run for real (scripts/review-runner.sh reviewer --once) against a fake model endpoint that nothing listens on: with the device marked failed it
// prints the no-model-call line and leaves the review item where it was; without the mark it does not print that line.
function runReviewTick(extra) {
  const { root, env } = sandbox();
  const P = path.join(root, 'P');
  for (const d of ['pending', 'review', 'blocked', 'done', 'approved', 'drafting']) fs.mkdirSync(path.join(P, 'queue', d), { recursive: true });
  fs.writeFileSync(path.join(P, 'task-domains.json'), '{}');
  fs.mkdirSync(path.join(root, 'repo'), { recursive: true });
  fs.mkdirSync(path.join(root, 'home'), { recursive: true });
  const item = path.join(P, 'queue', 'review', 'waiting-review.json');
  if (extra.failed) fs.writeFileSync(item, JSON.stringify({ id: 'waiting-review', domain: 'default', source: 'trouble_log', title: 't', promptContext: {} }));
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ repoRoot: path.join(root, 'repo'), pipelineDir: P, domainsPath: path.join(P, 'task-domains.json'), label: 'P' }]));
  const endpoint = 'http://127.0.0.1:9';
  if (extra.failed) { fs.mkdirSync(env.AGENT_MANAGER_GPU_FAILED_DIR, { recursive: true }); fs.writeFileSync(g.stateFile(g.deviceKey(endpoint), env), '{}'); }
  const r = spawnSync('bash', [path.join(__dirname, '..', 'scripts', 'review-runner.sh'), 'reviewer', '--once'], {
    encoding: 'utf8', timeout: 40000, killSignal: 'SIGKILL',
    env: { ...process.env, ...env, HOME: path.join(root, 'home'), OLLAMA_URL: endpoint, MODEL_URL: endpoint, LOCAL_MODEL: 'x', AGENT_MANAGER_TASK_SOURCES: 'none-such',
      AGENT_MANAGER_PROJECTS_PATH: projectsPath, AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'), ORC_TICK_SECS: '2', AGENT_MANAGER_ENDPOINT_PROBE: 'off',
      AGENT_MANAGER_MEM_PRESSURE_MARKER: path.join(root, 'no-pressure'), AGENT_MANAGER_COMFY_LEASE_PATH: path.join(root, 'no-lease'),
      AGENT_MANAGER_REPO_ROOT: path.join(root, 'repo'), AGENT_MANAGER_PIPELINE_DIR: P, AGENT_MANAGER_DOMAINS_PATH: path.join(P, 'task-domains.json'), AGENT_MANAGER_INSTANCES_DIR: path.join(P, 'instances') },
  });
  const out = `${r.stdout}\n${r.stderr}`;
  const stillThere = fs.existsSync(item);
  fs.rmSync(root, { recursive: true, force: true });
  return { out, stillThere, status: r.status };
}

test('review-runner.sh makes no model call and leaves the item while the device is marked failed', () => {
  const r = runReviewTick({ failed: true });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /GPU failed .* making no model call this tick/);
  assert.doesNotMatch(r.out, /reviewing queue\/review|review call/i);
  assert.equal(r.stillThere, true, 'the review item was not touched');
});

test('review-runner.sh without the failed mark goes on with its tick (nothing waiting, so it ends at once) and does not print the no-model-call line', () => {
  const r = runReviewTick({ failed: false });   // no review item here: a waiting one would start a real review call
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /tick: scanning queue\/review/);
  assert.doesNotMatch(r.out, /making no model call/);
});

test('respond unloads through the arbiter itself: the post goes to the lane endpoint with keep_alive 0 and nothing else is sent', async () => {
  const { root, env } = sandbox();
  const posts = [];
  const { deps } = fakes(env, { unloadLane: undefined, post: async (url, body) => { posts.push([url, body]); return { status: 200 }; } });
  delete deps.unloadLane;
  const r = await g.respond({ device: g.deviceKey(LOCAL), reason: 'x' }, deps);
  assert.deepEqual(r.state.steps.unload, { 'worker-3090': true });
  assert.deepEqual(posts, [['http://localhost:11434/api/generate', { model: 'ornith:35b', keep_alive: 0 }]]);
  fs.rmSync(root, { recursive: true, force: true });
});
