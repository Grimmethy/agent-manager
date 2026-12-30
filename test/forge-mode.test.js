'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { on, markerPath } = require('../src/forge-mode.js');

// Every side effect is injected. HOME and FORGE_MODE_PROC are temp folders; nothing reads the real /proc, processes or ComfyUI.
function makeWorld({ availKB = 20000000, pressure = 10, drains = [], holders = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mode-order-'));
  const proc = path.join(home, 'proc');
  fs.mkdirSync(path.join(proc, 'pressure'), { recursive: true });
  fs.writeFileSync(path.join(proc, 'meminfo'), `MemAvailable: ${availKB} kB\n`);
  const writePressure = (v) => fs.writeFileSync(path.join(proc, 'pressure', 'io'), `some avg10=${v} avg60=0.00 avg300=0.00 total=1\n`);
  writePressure(pressure);
  const env = { HOME: home, FORGE_MODE_PROC: proc };
  const pidDir = path.join(home, '.local', 'state', 'agent-manager', 'pids');
  fs.mkdirSync(pidDir, { recursive: true });
  for (const d of drains) fs.writeFileSync(path.join(pidDir, `drain-${d.name}.pid`), String(d.pid));
  for (const h of holders) {
    fs.mkdirSync(path.join(proc, String(h.pid)));
    fs.writeFileSync(path.join(proc, String(h.pid), 'comm'), `${h.comm}\n`);
    fs.writeFileSync(path.join(proc, String(h.pid), 'cmdline'), h.comm);
    fs.writeFileSync(path.join(proc, String(h.pid), 'io'), 'read_bytes: 0\nwrite_bytes: 0\n');
  }
  const lines = [];
  let sleeps = 0;
  const io = {
    env,
    now: () => Date.now(),
    sleep: async () => {
      sleeps += 1;
      // Between the two holder samples the counters grow, so each holder shows real disk traffic.
      for (const h of holders) fs.writeFileSync(path.join(proc, String(h.pid), 'io'), `read_bytes: ${h.mb * 1048576 * sleeps}\nwrite_bytes: 0\n`);
    },
    log: (l) => lines.push(l),
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    modelsMB: async () => 0,
    pf: async (method, p) => (p === '/api/gpu/acquire' ? { status: 200, json: {} } : { status: 200, json: { active: false } }),
    processAlive: () => false,
    watchDir: () => () => {},
  };
  return { io, env, lines, writePressure, markerExists: () => fs.existsSync(markerPath(env)) };
}

test('pressure 90 that falls to 20 once the marker exists: Forge mode on', async () => {
  const w = makeWorld({ pressure: 90, drains: [{ name: 'worker-1', pid: 4242 }] });
  let checks = 0;
  w.io.processAlive = () => {
    checks += 1;
    if (checks === 1) return true;               // the first look: worker-1 is still running
    if (w.markerExists()) w.writePressure(20);   // it exits once the marker is there, and the pressure falls with it
    return false;
  };
  w.io.watchDir = (dir, cb) => { setTimeout(cb, 5); return () => {}; };
  assert.equal(await on({ drainWaitMs: 1000 }, w.io), 0);
  const st = JSON.parse(fs.readFileSync(markerPath(w.env), 'utf8'));
  assert.equal(st.settling, false);
  assert.ok(w.lines.some((l) => l.includes('I/O pressure after the drain wait: 20%')), w.lines.join('\n'));
});

test('pressure held at 90: refused, no marker afterwards, and the holders are named', async () => {
  const w = makeWorld({ pressure: 90, holders: [{ pid: 501, comm: 'comfyui', mb: 300 }, { pid: 502, comm: 'python3', mb: 100 }] });
  assert.equal(await on({ drainWaitMs: 50 }, w.io), 1);
  assert.equal(w.markerExists(), false);
  const text = w.lines.join('\n');
  assert.ok(text.includes('I/O pressure (some, 10 s) is 90%'), text);
  assert.ok(text.includes('comfyui'), text);
  assert.ok(text.includes('python3'), text);
});

test('a program still alive at the wait limit: progress names it and the refusal names it', async () => {
  const w = makeWorld({ pressure: 10, drains: [{ name: 'worker-1', pid: 4242 }, { name: 'worker-2', pid: 4243 }] });
  w.io.processAlive = () => true;
  assert.equal(await on({ drainWaitMs: 50 }, w.io), 1);
  const text = w.lines.join('\n');
  assert.ok(text.includes('waiting for 2 program(s)'), text);
  assert.ok(text.includes('worker-1') && text.includes('worker-2'), text);
  assert.ok(text.includes('still running at the wait limit: worker-1, worker-2'), text);
  assert.equal(w.markerExists(), false);
  assert.ok(!text.includes('I/O pressure after the drain wait'), 'pressure must not be read while a program is alive');
});

test('memory shortfall: refused, no marker, no drain wait, no pressure reading', async () => {
  const w = makeWorld({ availKB: 2000 * 1024, pressure: 90 });
  let waited = false;
  w.io.processAlive = () => { waited = true; return false; };
  w.io.watchDir = () => { waited = true; return () => {}; };
  assert.equal(await on({ drainWaitMs: 50 }, w.io), 1);
  assert.equal(w.markerExists(), false);
  assert.equal(waited, false);
  const text = w.lines.join('\n');
  assert.ok(text.includes('refused: MemAvailable'), text);
  assert.ok(!text.includes('marker created'), text);
  assert.ok(!text.includes('I/O pressure'), text);
});

test('memory passes: the marker is written before the first I/O pressure reading', async () => {
  const w = makeWorld({ pressure: 10 });
  assert.equal(await on({ drainWaitMs: 50 }, w.io), 0);
  const markerAt = w.lines.findIndex((l) => l.includes('marker created'));
  const pressureAt = w.lines.findIndex((l) => l.includes('I/O pressure after the drain wait'));
  assert.ok(markerAt >= 0 && pressureAt > markerAt, `marker line ${markerAt}, pressure line ${pressureAt}`);
});
