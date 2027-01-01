'use strict';

// Forge mode (2026-11-12): put the machine into 'image run' state for the duration of a run and put everything back after, with ONE command
//   node src/forge-mode.js on [--vm off|keep] | off | status [--json] | expire        (scripts/forge-mode.sh is the thin wrapper; the dashboard route calls the same functions)
// The pipeline is PAUSED, not stopped: nothing is killed, nothing has to be restarted by hand afterwards.
//   marker      ~/.local/state/agent-manager/pipeline-paused (JSON): drains finish their tick and exit and no trigger starts one while it exists (the drains' marker check accepts it
//               next to pipeline-stopped); the watchdog's triggers start the drains again on their next wake after `off` removes it.
//   GPU session POST <PromptForge>/api/gpu/acquire {owner:'forge-mode'}: PromptForge evicts the local models and starts ComfyUI, and while the lease is held the workers and reviewers idle
//               by themselves (scripts/agent-manager-common.sh comfyui_lease_held) and resume when it is released. No second mechanism is invented here.
//   P40 VM      --vm off shuts the libvirt domain down gracefully and waits for 'shut off'; `off` starts it again only if forge mode shut it down. Default: keep.
// `on` order (2026-12-29): (1) MemAvailable check, refused with the numbers and what holds the memory when it would be under 10 GB after the planned steps; no marker and no pressure read yet.
// (2) pipeline-paused marker written (settling true, ownerPid, startedAt). (3) wait for the drains and sweeps to exit (src/forge-drain-wait.js, at most DRAIN_WAIT_MS); a program still alive then refuses the run and is named.
// (4) ONE I/O pressure read (some, 10 s), taken after the drains exit: 50 percent or more refuses, names the holders and removes the marker. (5) GPU session, then the VM, then the marker is rewritten with settling false.
// Open question (HUB0775-05, not resolved here): whether avg10 or the one-minute average is the right 'still busy' measure for step (4).
// A failing step rolls the earlier ones back. Forge mode ends by itself after 6 hours or when the GPU session is gone (`expire`, called by the watchdog). One log line per step.
// Standard library only; every side effect goes through an injectable `io` so the tests never touch the machine.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { waitForDrains } = require('./forge-drain-wait.js');
const { setPause, clearPause, readPause } = require('./worker-switch.js');

const MIN_AVAIL_MB = 10240;
const MAX_IO_SOME10 = 50;
const MAX_AGE_MIN = 360;
const VM_WAIT_S = 180;
// Longest wait for the drains and sweeps to exit after the pipeline-paused marker is written. on() takes drainWaitMs to inject a shorter one in tests.
const DRAIN_WAIT_MS = 300000;

// Per-request limits for the PromptForge calls (realIo). SHORT_LIMIT_MS: ordinary calls (status, release, off).
// ACQUIRE_LIMIT_MS: POST /api/gpu/acquire, which waits while ComfyUI starts. The acquire limit must stay above 900 s.
// Sources: PromptForge start limit 300 s (promptforge repo); window run ENTER_WAIT 900 s (promptforge scripts/jobs/window_run.py);
// GPU_ON_LIMIT_S 1080 s in python/dashboard/forge_mode.py. Required ordering: 900 s < ACQUIRE_LIMIT_MS/1000 < GPU_ON_LIMIT_S.
const SHORT_LIMIT_MS = 60000;
const ACQUIRE_LIMIT_MS = 1020000;

const stateDir = (env) => path.join((env && env.HOME) || os.homedir(), '.local', 'state', 'agent-manager');
const markerPath = (env) => path.join(stateDir(env), 'pipeline-paused');

function readMarker(env) {
  try { return JSON.parse(fs.readFileSync(markerPath(env), 'utf8')); } catch { return null; }
}

// A marker still flagged settling: true whose on() process is gone was left by a run that was killed mid-settle.
// (Pid reuse can make a dead owner look alive; accepted, and the expire() path catches it once the pid is free again.)
function ownerAlive(st) {
  try { process.kill(Number(st.ownerPid), 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// ---- readings (from /proc, or FORGE_MODE_PROC for tests) ----
function readings(env = process.env) {
  const proc = env.FORGE_MODE_PROC || '/proc';
  let availMB = null, io = null;
  try { const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync(path.join(proc, 'meminfo'), 'utf8')); if (m) availMB = Number(m[1]) / 1024; } catch { /* unreadable */ }
  try { const m = /^some avg10=([\d.]+)/m.exec(fs.readFileSync(path.join(proc, 'pressure', 'io'), 'utf8')); if (m) io = Number(m[1]); } catch { /* unreadable */ }
  return { availMB, io };
}

// Memory alone (no pressure read), for the pre-check that runs before the marker is written.
function readMem(env = process.env) {
  const proc = env.FORGE_MODE_PROC || '/proc';
  try { const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync(path.join(proc, 'meminfo'), 'utf8')); if (m) return Number(m[1]) / 1024; } catch { /* unreadable */ }
  return null;
}

// I/O pressure alone, read once after the drain wait. null when unreadable.
function readIo(env = process.env) {
  const proc = env.FORGE_MODE_PROC || '/proc';
  try { const m = /^some avg10=([\d.]+)/m.exec(fs.readFileSync(path.join(proc, 'pressure', 'io'), 'utf8')); if (m) return Number(m[1]); } catch { /* unreadable */ }
  return null;
}

// 2026-12-15: who is producing the I/O pressure right now, so a refusal names its cause instead of only the number. Two samples of every readable
// /proc/<pid>/io (read_bytes + write_bytes, real disk traffic) one second apart; the busiest few, with the pipeline's own processes marked.
// Returns [] when nothing could be read. Nothing is paused or waited on here: the refusal just says what it saw.
const PIPELINE_PROC = /agent-manager|queue-watcher|overseer|local-worker|review-runner|apply-task|feature-source|shepherd/i;
function ioSample(proc) {
  const out = new Map();
  let pids = [];
  try { pids = fs.readdirSync(proc).filter((n) => /^\d+$/.test(n)); } catch { return out; }
  for (const pid of pids) {
    try {
      const t = fs.readFileSync(path.join(proc, pid, 'io'), 'utf8');
      const r = /^read_bytes:\s*(\d+)/m.exec(t); const w = /^write_bytes:\s*(\d+)/m.exec(t);
      if (!r || !w) continue;
      out.set(pid, Number(r[1]) + Number(w[1]));
    } catch { /* gone or not readable */ }
  }
  return out;
}
async function ioHolders(io, n = 3, windowMs = 1000) {
  const proc = io.env.FORGE_MODE_PROC || '/proc';
  const a = ioSample(proc);
  await io.sleep(windowMs);
  const b = ioSample(proc);
  const rows = [];
  for (const [pid, after] of b) {
    if (!a.has(pid) || after <= a.get(pid)) continue;
    let comm = pid; let cmd = '';
    try { comm = fs.readFileSync(path.join(proc, pid, 'comm'), 'utf8').trim() || pid; } catch { /* keep pid */ }
    try { cmd = fs.readFileSync(path.join(proc, pid, 'cmdline'), 'utf8').replace(/\0/g, ' '); } catch { /* none */ }
    rows.push({ pid, comm, mbps: (after - a.get(pid)) / 1048576 / (windowMs / 1000), pipeline: PIPELINE_PROC.test(`${comm} ${cmd}`) });
  }
  return rows.sort((x, y) => y.mbps - x.mbps).slice(0, n).map((r) => `${r.comm} (pid ${r.pid}) ${r.mbps.toFixed(1)} MB/s${r.pipeline ? ' [pipeline]' : ''}`);
}

function topRss(exec, n = 5) {
  const r = exec('ps', ['-eo', 'rss=,comm=', '--sort=-rss']);
  return String(r.stdout || '').split('\n').filter(Boolean).slice(0, n).map((l) => { const [rss, ...c] = l.trim().split(/\s+/); return `${c.join(' ')} ${(Number(rss) / 1024).toFixed(0)} MB`; });
}

// -> { ok, reasons[], top[] }. plannedFreeMB: what the planned steps will give back (the VM when it goes, the models PromptForge evicts).
function preflight({ availMB, io, plannedFreeMB = 0, minAvailMB = MIN_AVAIL_MB, maxIo = MAX_IO_SOME10, top = [], counted = null, ioTop = [] }) {
  const reasons = [];
  if (availMB === null || availMB === undefined) reasons.push('MemAvailable is unreadable');
  else if (availMB + plannedFreeMB < minAvailMB) {
    const c = counted ? ` (VM ${Math.round(counted.vmMB)} MB + resident models ${Math.round(counted.modelsMB)} MB${counted.modelsError ? `; models not counted, ${counted.modelsError}` : ''})` : '';
    reasons.push(`MemAvailable ${Math.round(availMB)} MB + ${Math.round(plannedFreeMB)} MB freed by the plan = ${Math.round(availMB + plannedFreeMB)} MB, under the ${minAvailMB} MB needed${c}`);
  }
  if (io !== null && io !== undefined && io >= maxIo) reasons.push(`I/O pressure (some, 10 s) is ${io}%, the limit is under ${maxIo}%${ioTop.length ? `; producing it now: ${ioTop.join(', ')}` : ''}`);
  return { ok: reasons.length === 0, reasons, top };
}

// ---- real io (replaced in tests) ----
function realIo(env = process.env, limits = { short: SHORT_LIMIT_MS, acquire: ACQUIRE_LIMIT_MS }) {
  const pf = (env.FORGE_MODE_PF_URL || 'http://localhost:7430').replace(/\/$/, '');
  const request = (method, p, body, limit = limits.short) => new Promise((resolve) => {
    const u = new URL(pf + p);
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ method, hostname: u.hostname, port: u.port, path: u.pathname, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}, timeout: limit }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => { let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { /* not json */ } resolve({ status: res.statusCode, json: j }); });
    });
    req.on('error', (e) => resolve({ status: 0, error: e.message })); req.on('timeout', () => { req.destroy(); resolve({ status: 0, error: 'timeout' }); });
    if (data) req.write(data); req.end();
  });
  return {
    env,
    limits,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    // Liveness of a drain pid (EPERM means it exists under another user) and a directory watch returning its closer.
    processAlive: (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } },
    watchDir: (dir, cb) => { const w = fs.watch(dir, () => cb()); return () => w.close(); },
    log: (line) => process.stdout.write(`[forge-mode] ${line}\n`),
    exec: (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: SHORT_LIMIT_MS }); return { status: r.status === null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' }; },
    pf: request,
    // Resident Ollama models (/api/ps size, MiB). REJECTS with a readable message when Ollama cannot be asked, so a failed reading is never mistaken for 'no model resident'.
    modelsMB: () => new Promise((resolve, reject) => {
      const o = (env.OLLAMA_URL || 'http://localhost:11434').replace(/\/$/, '');
      const u = new URL(o + '/api/ps');
      const rq = http.get({ hostname: u.hostname, port: u.port, path: u.pathname, timeout: 5000 }, (rs) => {
        const c = []; rs.on('data', (d) => c.push(d));
        rs.on('end', () => {
          let r = null;
          try { r = JSON.parse(Buffer.concat(c).toString()); } catch (e) { reject(new Error(`Ollama /api/ps answered with unreadable JSON (${e.message})`)); return; }
          if (!r || !Array.isArray(r.models)) { reject(new Error('Ollama /api/ps answered without a models list')); return; }
          resolve(r.models.reduce((a, m) => a + (m.size || 0), 0) / 1048576);
        });
      });
      rq.on('error', (e) => reject(new Error(`Ollama /api/ps unreachable (${e.message})`)));
      rq.on('timeout', () => rq.destroy(new Error('timed out after 5 s')));
    }),
  };
}

const domain = (env) => env.FORGE_MODE_VM_DOMAIN || 'p40-passthrough';
const virsh = (io, ...args) => io.exec('virsh', ['-c', 'qemu:///system', ...args]);
const vmState = (io) => String(virsh(io, 'domstate', domain(io.env)).stdout || '').trim();

async function waitVm(io, want, seconds) {
  const t0 = io.now();
  for (;;) {
    if (vmState(io) === want) return true;
    if ((io.now() - t0) / 1000 >= seconds) return false;
    await io.sleep(3000);
  }
}

// -> { modelsMB, modelsError }: the resident Ollama models' memory, or 0 with the reason the reading failed (never a silent 0).
async function modelsReading(io) {
  try { return { modelsMB: Number(await io.modelsMB()) || 0, modelsError: null }; } catch (e) { return { modelsMB: 0, modelsError: e && e.message ? e.message : String(e) }; }
}

// ---- on ----
async function on({ vm = 'keep', drainWaitMs = DRAIN_WAIT_MS } = {}, io = realIo()) {
  const env = io.env;
  const prior = readMarker(env);
  if (prior && prior.settling && !ownerAlive(prior)) {
    io.log('a forge-mode run was killed mid-settle; clearing its leftovers');
    await off(io, 'the on() run that wrote the marker died');
  } else if (prior) { io.log('already in forge mode (see status)'); return 0; }
  const vmRunning = vm === 'off' && vmState(io) === 'running';
  const availMB = readMem(env);
  const vmMB = vmRunning ? Number(env.FORGE_MODE_VM_MB || 4300) : 0;
  const mm = await modelsReading(io);
  const planned = vmMB + mm.modelsMB;
  // Memory only here: the I/O pressure is read after the drain wait, so no pressure reading is taken before the marker exists.
  const pre = preflight({ availMB, io: null, plannedFreeMB: planned, top: topRss(io.exec), counted: { vmMB, modelsMB: mm.modelsMB, modelsError: mm.modelsError } });
  if (!pre.ok) {
    io.log(`refused: ${pre.reasons.join('; ')}`);
    if (pre.top.length) io.log(`holding memory: ${pre.top.join(', ')}`);
    if (vm !== 'off') io.log('hint: --vm off shuts the P40 VM down and frees about 4 GB');
    return 1;
  }
  io.log(`preflight ok (MemAvailable ${Math.round(availMB)} MB)`);
  const undo = [];
  const fail = async (why) => { io.log(`failed: ${why}; rolling back`); for (const u of undo.reverse()) await u(); return 1; };
  const startedAt = new Date(io.now()).toISOString();
  const state = { since: startedAt, startedAt, vm, vmShutDown: false, gpu: false, settling: true, ownerPid: process.pid };
  fs.mkdirSync(stateDir(env), { recursive: true });
  fs.writeFileSync(markerPath(env), JSON.stringify(state));
  undo.push(async () => { try { fs.unlinkSync(markerPath(env)); io.log('rolled back: marker removed'); } catch { /* gone */ } });
  io.log('step 1: pipeline-paused marker created (drains finish their tick and exit; no trigger starts one)');
  try {
  // Step 2: wait for the drains and sweeps to exit. A program still alive at the limit refuses the run and the marker is rolled back.
  const pidDir = path.join(stateDir(env), 'pids');
  fs.mkdirSync(pidDir, { recursive: true });
  const drained = await waitForDrains(io, { pidDir, timeoutMs: drainWaitMs, onProgress: (l) => io.log(`drain wait: ${l}`) });
  if (!drained.done || drained.stillRunning.length) return fail(`still running at the wait limit: ${drained.stillRunning.join(', ')}`);
  // Step 3: the one I/O pressure reading, taken after the drains have exited.
  const after = readIo(env);
  if (after !== null && after >= MAX_IO_SOME10) {
    const holders = await ioHolders(io);
    io.log(`refused: I/O pressure (some, 10 s) is ${after}%, the limit is under ${MAX_IO_SOME10}%${holders.length ? `; producing it now: ${holders.join(', ')}` : ''}`);
    return fail('I/O pressure still over the limit after the drain wait');
  }
  io.log(`I/O pressure after the drain wait: ${after === null ? 'unreadable' : `${after}%`}`);
  // Sweeps marker: forge mode holds the background sweeps too. A sweeps pause the owner already set is kept as it is (and left alone on off).
  let sweepsSet = false;
  if (!readPause('sweeps', env)) {
    setPause('sweeps', { reason: 'forge mode', source: 'forge' }, env);
    sweepsSet = true;
    undo.push(async () => { const m = readPause('sweeps', env); if (m && m.source === 'forge') clearPause('sweeps', env); io.log('rolled back: sweeps pause removed'); });
    io.log('step 2b: sweeps pause set (source forge)');
  } else io.log('step 2b: sweeps already paused by its owner; left as it is');
  const acquireLimit = (io.limits && io.limits.acquire) || ACQUIRE_LIMIT_MS;
  const acq = await io.pf('POST', '/api/gpu/acquire', { owner: 'forge-mode' }, acquireLimit);
  if (acq.status !== 200) return fail(`GPU session refused (${acq.status || acq.error})`);
  state.gpu = true;
  undo.push(async () => { await io.pf('POST', '/api/gpu/release', {}); io.log('rolled back: GPU session released'); });
  io.log('step 2: GPU session taken (local models evicted, ComfyUI started; workers idle while the lease is held)');
  if (vm === 'off' && vmRunning) {
    const sd = virsh(io, 'shutdown', domain(env));
    if (sd.status !== 0) return fail(`virsh shutdown failed (${String(sd.stderr).trim()})`);
    if (!(await waitVm(io, 'shut off', VM_WAIT_S))) return fail(`the VM did not shut off within ${VM_WAIT_S} s`);
    state.vmShutDown = true;
    undo.push(async () => { virsh(io, 'start', domain(env)); io.log('rolled back: VM started'); });
    io.log('step 3: P40 VM shut off');
  } else io.log(`step 3: P40 VM left as it is (${vm === 'off' ? 'not running' : 'keep'})`);
  state.settling = false;
  fs.writeFileSync(markerPath(env), JSON.stringify(state));
  io.log('forge mode is on (it ends by itself after 6 hours or when the GPU session is gone)');
  return 0;
  } catch (e) {
    // Any exception after the marker exists rolls back the same way a failed step does, so no marker is left behind.
    return fail(`unexpected error (${e && e.message ? e.message : e})`);
  }
}

// ---- off ----
async function off(io = realIo(), reason = '') {
  const env = io.env;
  const st = readMarker(env);
  if (!st) { io.log('not in forge mode'); return 0; }
  let code = 0;
  io.log(`turning forge mode off${reason ? ` (${reason})` : ''}`);
  if (st.vmShutDown) { const r = virsh(io, 'start', domain(env)); io.log(r.status === 0 ? 'step 1: P40 VM started' : `step 1: P40 VM start FAILED (${String(r.stderr).trim()})`); if (r.status !== 0) code = 1; } else io.log('step 1: P40 VM was not shut down by forge mode: untouched');
  const rel = await io.pf('POST', '/api/gpu/release', {});
  io.log(rel.status === 200 ? 'step 2: GPU session released (workers resume by themselves)' : `step 2: GPU session release FAILED (${rel.status || rel.error}); it ends by itself after 20 minutes idle`);
  if (rel.status !== 200) code = 1;
  try { fs.unlinkSync(markerPath(env)); } catch { /* gone */ }
  io.log('step 3: pipeline-paused marker removed (the triggers restart the drains on their next wake)');
  const sweeps = readPause('sweeps', env);
  if (sweeps && sweeps.source === 'forge') { clearPause('sweeps', env); io.log('step 4: sweeps pause (set by forge mode) removed'); }
  else io.log('step 4: sweeps pause left as it is (set by its owner, or absent)');
  return code;
}

// ---- status / expire ----
async function status(io = realIo()) {
  const env = io.env;
  const st = readMarker(env);
  const rd = readings(env);
  const g = await io.pf('GET', '/api/gpu/status');
  const mm = await modelsReading(io);
  const age = st ? Math.max(0, Math.round((io.now() - Date.parse(st.since)) / 60000)) : null;
  return { paused: !!st, since: st ? st.since : null, ageMin: age, expiresInMin: st ? Math.max(0, MAX_AGE_MIN - age) : null, vm: { domain: domain(env), state: vmState(io), shutDownByForgeMode: !!(st && st.vmShutDown) },
    gpuSession: { active: !!(g.json && g.json.active), reachable: g.status === 200 }, memAvailMB: rd.availMB === null ? null : Math.round(rd.availMB), ioSome10: rd.io, modelsMB: Math.round(mm.modelsMB), modelsError: mm.modelsError, top: topRss(io.exec, 3), ioTop: rd.io !== null && rd.io !== undefined && rd.io >= MAX_IO_SOME10 ? await ioHolders(io) : [] };
}

async function expire(io = realIo()) {
  const st = readMarker(io.env);
  if (!st) return { expired: false, reason: 'not in forge mode' };
  if (st.settling && !ownerAlive(st)) { const why = 'the on() run that wrote the marker died'; await off(io, why); return { expired: true, reason: why }; }
  const age = (io.now() - Date.parse(st.since)) / 60000;
  const g = await io.pf('GET', '/api/gpu/status');
  const gone = g.status === 200 && g.json && g.json.active === false;
  if (age >= MAX_AGE_MIN || gone) { const why = age >= MAX_AGE_MIN ? `${Math.round(age)} min old` : 'the GPU session is gone'; await off(io, why); return { expired: true, reason: why }; }
  return { expired: false, reason: 'still running' };
}

async function main(argv, io = realIo()) {
  const cmd = argv[0];
  if (cmd === 'on') { const i = argv.indexOf('--vm'); return on({ vm: i >= 0 ? argv[i + 1] : 'keep' }, io); }
  if (cmd === 'off') return off(io);
  if (cmd === 'status') { const s = await status(io); if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(s)}\n`); else io.log(`${s.paused ? `PAUSED since ${s.since} (${s.ageMin} min, ends in ${s.expiresInMin} min)` : 'not in forge mode'}; GPU session ${s.gpuSession.active ? 'active' : 'none'}; VM ${s.vm.state}; MemAvailable ${s.memAvailMB} MB; I/O ${s.ioSome10}%`); return 0; }
  if (cmd === 'expire') { const r = await expire(io); io.log(`expire: ${r.reason}`); return 0; }
  process.stderr.write('usage: forge-mode.sh on [--vm off|keep] | off | status [--json] | expire\n');
  return 2;
}

if (require.main === module) main(process.argv.slice(2)).then((c) => process.exit(c)).catch((e) => { process.stderr.write(`[forge-mode] failed: ${e && e.message ? e.message : e}\n`); process.exit(1); });

module.exports = { SHORT_LIMIT_MS, ACQUIRE_LIMIT_MS, MIN_AVAIL_MB, MAX_IO_SOME10, MAX_AGE_MIN, VM_WAIT_S, markerPath, readMarker, readings, preflight, on, off, status, expire, main, realIo };
