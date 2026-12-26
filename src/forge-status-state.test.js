'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// src/forge-mode.js status(): state ('paused' | 'lease-held' | 'off'), markerPresent, gpuSessionActive, cloudLanes, reason,
// and the rollback log line that names its caller. Every side effect is injected; nothing touches the real machine.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fm = require('./forge-mode.js');

function world({ availMB = 15000, active = false, procOverride, acquireStatus = 200 } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-status-'));
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-status-proc-'));
  fs.mkdirSync(path.join(proc, 'pressure'));
  fs.writeFileSync(path.join(proc, 'meminfo'), `MemTotal: 20000000 kB\nMemAvailable: ${Math.round(availMB * 1024)} kB\n`);
  fs.writeFileSync(path.join(proc, 'pressure', 'io'), 'some avg10=1.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n');
  fs.writeFileSync(path.join(proc, 'pressure', 'memory'), 'some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n');
  const env = { HOME: home, FORGE_MODE_PROC: procOverride === undefined ? proc : procOverride };
  const logs = [];
  const io = {
    env, now: () => Date.parse('2026-11-12T12:00:00Z'), sleep: async () => {}, log: (l) => logs.push(l),
    exec: (cmd, args) => {
      if (cmd === 'ps') return { status: 0, stdout: '100 bash\n' };
      if (args[2] === 'domstate') return { status: 0, stdout: 'running\n' };
      return { status: 1, stdout: '' };
    },
    pf: async (method, p) => {
      if (p === '/api/gpu/status') return { status: 200, json: { active } };
      if (p === '/api/gpu/acquire') return { status: acquireStatus, json: {} };
      if (p === '/api/gpu/release') return { status: 200, json: {} };
      return { status: 404 };
    },
    modelsMB: async () => 0,
  };
  return { home, io, logs };
}

function writeMarker(home) {
  const p = path.join(home, '.local', 'state', 'agent-manager', 'pipeline-paused');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ since: '2026-11-12T11:00:00Z', vm: 'keep', vmShutDown: false, settling: false }));
  return p;
}

test('status: marker present gives state paused, whatever the GPU session says', async () => {
  const w = world({ active: true });
  writeMarker(w.home);
  const s = await fm.status(w.io);
  assert.equal(s.state, 'paused');
  assert.equal(s.markerPresent, true);
  assert.equal(s.gpuSessionActive, true);
});

test('status: no marker and a live GPU session gives state lease-held', async () => {
  const w = world({ active: true });
  const s = await fm.status(w.io);
  assert.equal(s.state, 'lease-held');
  assert.equal(s.markerPresent, false);
  assert.equal(s.gpuSessionActive, true);
});

test('status: no marker and no live GPU session gives state off', async () => {
  const w = world({ active: false });
  const s = await fm.status(w.io);
  assert.equal(s.state, 'off');
  assert.equal(s.markerPresent, false);
  assert.equal(s.gpuSessionActive, false);
});

test('status: returns the new fields and keeps the existing ones', async () => {
  const w = world({ active: false, availMB: 15000 });
  const s = await fm.status(w.io);
  for (const k of ['state', 'markerPresent', 'gpuSessionActive', 'cloudLanes', 'reason', 'paused', 'since', 'ageMin', 'expiresInMin', 'vm', 'gpuSession']) {
    assert.ok(k in s, `missing ${k}`);
  }
  assert.equal(s.cloudLanes, 'keep');
  assert.match(s.reason, /MemAvailable 15000 MB/);
});

test('status: a failing gate reading still returns, with cloudLanes null and a reason string', async () => {
  const w = world({ procOverride: 42 });   // a non-string proc root makes the gate's reading throw
  const s = await fm.status(w.io);
  assert.equal(s.state, 'off');
  assert.equal(s.cloudLanes, null);
  assert.match(s.reason, /^cloud-lane gate failed: /);
});

test('on: the rollback that removes the marker logs its caller', async () => {
  const w = world({ acquireStatus: 503 });
  assert.equal(await fm.on({ vm: 'keep' }, w.io), 1);
  assert.ok(w.logs.includes('rolled back: marker removed (caller: on() rollback)'), w.logs.join('\n'));
  assert.equal(fs.existsSync(path.join(w.home, '.local', 'state', 'agent-manager', 'pipeline-paused')), false);
});

test('off: still removes the marker through its own path with its own log line', async () => {
  const w = world();
  const p = writeMarker(w.home);
  assert.equal(await fm.off(w.io, 'test'), 0);
  assert.equal(fs.existsSync(p), false);
  assert.ok(w.logs.some((l) => /turning forge mode off \(test\)/.test(l)));
  assert.ok(w.logs.some((l) => /step 3: pipeline-paused marker removed/.test(l)));
});
