'use strict';

// Forge mode and the sweeps pause: switch-on sets the sweeps marker (source forge); switch-off clears it only when Forge set it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const forge = require('./forge-mode.js');
const ws = require('./worker-switch.js');

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sweeps-'));
  return { HOME: home, AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(home, 'disabled-workers') };
}

function fakeIo(env, logs = []) {
  return {
    env,
    logs,
    log: (line) => logs.push(line),
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    pf: async () => ({ status: 200, json: {} }),
    now: () => Date.now(),
    sleep: async () => {},
    modelsMB: async () => 0,
    processAlive: () => false,
    watchDir: () => () => {},
  };
}

function writePipelineMarker(env) {
  const dir = path.join(env.HOME, '.local', 'state', 'agent-manager');
  fs.mkdirSync(dir, { recursive: true });
  const state = { since: new Date().toISOString(), startedAt: new Date().toISOString(), vm: 'keep', vmShutDown: false, gpu: true, settling: false, ownerPid: process.pid };
  fs.writeFileSync(path.join(dir, 'pipeline-paused'), JSON.stringify(state));
  return state;
}

test('off clears the sweeps pause that forge mode set', async () => {
  const env = sandbox();
  writePipelineMarker(env);
  ws.setPause('sweeps', { reason: 'forge mode', source: 'forge' }, env);
  assert.equal(ws.readPause('sweeps', env)?.source, 'forge');
  assert.equal(await forge.off(fakeIo(env)), 0);
  assert.equal(ws.readPause('sweeps', env), null);
});

test('off keeps a sweeps pause that the owner set manually', async () => {
  const env = sandbox();
  writePipelineMarker(env);
  ws.setPause('sweeps', { reason: 'owner', source: 'dashboard' }, env);
  assert.equal(await forge.off(fakeIo(env)), 0);
  assert.equal(ws.readPause('sweeps', env)?.source, 'dashboard');
});

test('on sets the sweeps pause with source forge when none is set', async () => {
  const env = sandbox();
  const proc = path.join(env.HOME, 'proc');
  fs.mkdirSync(path.join(proc, 'pressure'), { recursive: true });
  fs.writeFileSync(path.join(proc, 'meminfo'), 'MemAvailable:   20971520 kB\n');
  fs.writeFileSync(path.join(proc, 'pressure', 'io'), 'some avg10=1.00 avg60=1.00 avg300=1.00 total=1\n');
  env.FORGE_MODE_PROC = proc;
  const io = fakeIo(env);
  assert.equal(await forge.on({ vm: 'keep', drainWaitMs: 10 }, io), 0);
  assert.equal(ws.readPause('sweeps', env)?.source, 'forge');
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.HOME, '.local', 'state', 'agent-manager', 'pipeline-paused'), 'utf8')).settling, false);
});

test('on leaves an owner sweeps pause in place', async () => {
  const env = sandbox();
  const proc = path.join(env.HOME, 'proc');
  fs.mkdirSync(path.join(proc, 'pressure'), { recursive: true });
  fs.writeFileSync(path.join(proc, 'meminfo'), 'MemAvailable:   20971520 kB\n');
  fs.writeFileSync(path.join(proc, 'pressure', 'io'), 'some avg10=1.00 avg60=1.00 avg300=1.00 total=1\n');
  env.FORGE_MODE_PROC = proc;
  ws.setPause('sweeps', { reason: 'owner', source: 'dashboard' }, env);
  assert.equal(await forge.on({ vm: 'keep', drainWaitMs: 10 }, fakeIo(env)), 0);
  assert.equal(ws.readPause('sweeps', env)?.source, 'dashboard');
});

function procWithMemory(env) {
  const proc = path.join(env.HOME, 'proc');
  fs.mkdirSync(path.join(proc, 'pressure'), { recursive: true });
  fs.writeFileSync(path.join(proc, 'meminfo'), 'MemAvailable:   20971520 kB\n');
  fs.writeFileSync(path.join(proc, 'pressure', 'io'), 'some avg10=1.00 avg60=1.00 avg300=1.00 total=1\n');
  env.FORGE_MODE_PROC = proc;
}

test('a refused GPU session rolls back the sweeps pause that forge mode set', async () => {
  const env = sandbox();
  procWithMemory(env);
  const io = { ...fakeIo(env), pf: async () => ({ status: 503, json: {} }) };
  assert.equal(await forge.on({ vm: 'keep', drainWaitMs: 10 }, io), 1);
  assert.equal(ws.readPause('sweeps', env), null);
  assert.equal(fs.existsSync(path.join(env.HOME, '.local', 'state', 'agent-manager', 'pipeline-paused')), false);
});

test('a refused GPU session leaves an owner-set sweeps pause in place', async () => {
  const env = sandbox();
  procWithMemory(env);
  ws.setPause('sweeps', { reason: 'owner', source: 'dashboard' }, env);
  const io = { ...fakeIo(env), pf: async () => ({ status: 503, json: {} }) };
  assert.equal(await forge.on({ vm: 'keep', drainWaitMs: 10 }, io), 1);
  assert.equal(ws.readPause('sweeps', env)?.source, 'dashboard');
});
