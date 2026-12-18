'use strict';

// GPU failure response (owner order 2026-12-17: "when a GPU crashes the system must clear everything AUTOMATICALLY: any worker lanes that run on it get turned
// off and the CPU wiped; it must all happen automatically because this choked the entire machine while unresolved").
//
// What happened: the 3090 fell off the PCI bus (kernel NVRM Xid 79, then Xid 154 "Node Reboot Required"; nvidia-smi: "Unable to determine the device handle").
// Nothing noticed. The model server kept running with no GPU, loaded the 35B model on the CPU and was killed for memory 56 times in three hours, and the lane for that
// card kept claiming work against it.
//
// The response runs ONCE per failed device, started by an EVENT (never a timer, P-1):
//   - the kernel log line (a journalctl -k -f follower pipes lines into `watch-kernel`; scripts/queue-watcher.sh starts it), or
//   - a lane's own failed model call (local-worker.sh / review-runner.sh run `report` when a call fails with a connection error); `report` then asks nvidia-smi
//     before it acts, so a model server that merely stopped is NOT taken for a failed GPU.
// and does, in this order:
//   1. writes the state file <state dir>/gpu-failed/<device>.json with the reason ("GPU failed since <time>: <reason>"); it is created with the exclusive flag, so a
//      second event for the same device finds it and does nothing (the once-guard);
//   2. switches off every lane that depends on that device with the SAME marker the Workers tab uses (worker-switch.js setDisabled), the marker carrying the reason;
//   3. stops that device's model-calling clients cleanly: SIGTERM to the direct children (the in-flight draft or review call) of each lane daemon, found by the lane's
//      own pid file; the lane daemons themselves keep running (switched off, they heartbeat "disabled");
//   4. asks the model server's runner to unload through the arbiter (gpu-arbiter.js unloadLane, the one module allowed to send it), so the CPU copy of the model leaves memory;
//   5. files one premium friction task for the device when none is open.
// A review daemon on the device makes no model call while the state file exists (scripts/review-runner.sh asks `is-failed` at the top of every tick), so a lane on a
// failed GPU never leaves a model server loading the model on the CPU. The system's own ollama service unit is NOT changed here.
// Switching back on stays the owner's switch: the Workers tab toggle (worker-switch.js `enable`) removes the state file for that lane's device. Nothing here ever
// switches a lane on.
//
// Device = the model endpoint (host:port, localhost spellings equal) a lane's OLLAMA_URL names; cloud and script lanes are not devices.
// Stage 1 detects failures of the machine's OWN GPU (the kernel log and nvidia-smi are this machine's). A remote device (the P40 VM, the RX580 node) is not probed here.
//
//   node src/gpu-failure.js report --endpoint <url> --reason <text>   a lane's failed call: probe, then respond when the GPU really is gone
//   node src/gpu-failure.js watch-kernel                              read kernel lines on stdin; respond to an NVRM Xid 79 / 154 line
//   node src/gpu-failure.js is-failed <url>                           exit 0 when that endpoint's device is marked failed
//   node src/gpu-failure.js clear <url>                               remove the failed mark (the owner's switch does this through worker-switch.js)
//   node src/gpu-failure.js status                                    JSON of every failed device
//
//   AGENT_MANAGER_GPU_FAILED_DIR   override of the state directory (tests); default $HOME/.local/state/agent-manager/gpu-failed
//   AGENT_MANAGER_PIDS_DIR         override of the pid directory (tests); default $HOME/.local/state/agent-manager/pids

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { setDisabled } = require('./worker-switch.js');
const { normalizeEndpoint } = require('./gpu-guard.js');

const LOCAL_ENDPOINT = 'http://localhost:11434';           // the default model endpoint of the host lane (gpu-guard.js OLLAMA_URL default)
const PROBE_TIMEOUT_MS = 5000;                              // the timeout gpu-guard.js readFreeVramMb gives the same nvidia-smi call
const REPO = path.resolve(__dirname, '..');

// A kernel line that says the NVIDIA GPU is gone: Xid 79 (fallen off the bus), or Xid 154 with a reboot required, or the plain "fallen off the bus" text.
function kernelFailure(line) {
  const text = String(line || '');
  if (!/NVRM/.test(text)) return null;
  if (/fallen off the bus/i.test(text) || /Xid\b.*?:\s*79\b/.test(text)) return 'kernel: NVRM Xid 79 GPU has fallen off the bus';
  if (/Xid\b.*?:\s*154\b/.test(text) && /Reboot Required/i.test(text)) return 'kernel: NVRM Xid 154 GPU recovery needs a node reboot';
  return null;
}

// nvidia-smi could not open the device. `run` returns {status, stdout, stderr, error}. A missing nvidia-smi (error ENOENT) is a CPU-only box, not a failed GPU.
function probeFailure(result) {
  if (!result) return null;
  if (result.error) return result.error.code === 'ENOENT' ? null : `nvidia-smi could not run: ${result.error.message}`;
  const out = `${result.stdout || ''}\n${result.stderr || ''}`;
  const known = out.match(/Unable to determine the device handle[^\n]*|has fallen off the bus[^\n]*|No devices were found|Failed to initialize NVML[^\n]*|couldn't communicate with the NVIDIA driver[^\n]*/i);
  if (known) return `nvidia-smi: ${known[0].trim()}`;
  if (result.status !== 0) return `nvidia-smi exited ${result.status}`;
  return null;
}

function realRunSmi() {
  const r = spawnSync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error || (r.signal ? new Error(`killed by ${r.signal}`) : null) };
}

function stateDir(env = process.env) {
  return String(env.AGENT_MANAGER_GPU_FAILED_DIR || '').trim() || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'gpu-failed');
}

function pidsDir(env = process.env) {
  return String(env.AGENT_MANAGER_PIDS_DIR || '').trim() || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'pids');
}

function deviceKey(url) {
  return normalizeEndpoint(url || LOCAL_ENDPOINT);
}

function stateFile(device, env) {
  return path.join(stateDir(env), `${String(device).replace(/[^a-z0-9.:-]/gi, '_').replace(/:/g, '-')}.json`);
}

// The lanes that depend on `device`, with the pid files of their daemons. Cloud and script lanes are never on a device. The host lane (local) has no OLLAMA_URL of its
// own: it uses the process environment's, else the default.
function lanesOnDevice(device, lanes, env = process.env) {
  const workers = [];
  const reviewers = [];
  for (const lane of lanes || []) {
    if (!lane || lane.cloud || lane.script || lane.provider === 'cloud' || lane.provider === 'script') continue;
    const url = (lane.env && lane.env.OLLAMA_URL) || (lane.local ? env.OLLAMA_URL : '') || LOCAL_ENDPOINT;
    if (deviceKey(url) !== device) continue;
    workers.push({ id: lane.id, pidFile: `${lane.id}.pid`, model: lane.model || (lane.env && lane.env.LOCAL_MODEL) || env.LOCAL_MODEL || '', url });
    if (lane.reviewer && lane.reviewerId) {
      const gpu = lane.reviewerId === 'reviewer' ? '' : `-${String(lane.reviewerId).replace(/^reviewer-/, '')}`;
      reviewers.push({ id: lane.reviewerId, pidFile: `review-runner${gpu}.pid` });
    }
  }
  return { workers, reviewers };
}

function readPid(file) {
  try {
    const n = Number(String(fs.readFileSync(file, 'utf8')).trim().split(/\s+/)[0]);
    return Number.isInteger(n) ? n : null;
  } catch (e) {
    return null;
  }
}

function realListChildren(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number);
  } catch (e) {
    return [];
  }
}

// SIGTERM to the direct children of one daemon pid. Guards: the daemon pid and each child pid must be a whole number above 1, never this process, and never the
// daemon itself. `kill` is injected; the tests never signal a real process.
function stopChildren(daemonPid, { listChildren = realListChildren, kill = process.kill.bind(process), self = process.pid } = {}) {
  const stopped = [];
  if (!Number.isInteger(daemonPid) || daemonPid <= 1 || daemonPid === self) return stopped;
  for (const child of listChildren(daemonPid)) {
    if (!Number.isInteger(child) || child <= 1 || child === self || child === daemonPid) continue;
    try { kill(child, 'SIGTERM'); stopped.push(child); } catch (e) { /* already gone */ }
  }
  return stopped;
}

function slugOf(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function openTaskTitle(device) {
  return `GPU failed: the model device ${device} fell off the bus or cannot be opened; lanes on it were switched off`;
}

// True when a queue record for this device's task is in an open folder. The record file name holds the slug of the title (queue-adhoc-task.js).
function openTaskExists(device, pipelineDir) {
  const slug = slugOf(openTaskTitle(device)).slice(0, 60);
  for (const folder of ['adhoc', 'pending', 'needs-clarification', 'coordinating', 'blocked']) {
    let names = [];
    try { names = fs.readdirSync(path.join(pipelineDir, 'queue', folder)); } catch (e) { continue; }
    if (names.some((n) => n.includes(slug))) return true;
  }
  return false;
}

function realFileTask(device, reason, since, env = process.env) {
  const { getConfig } = require('./config.js');
  const { pipelineDir } = getConfig();
  if (openTaskExists(device, pipelineDir)) return { filed: false, note: 'a task for this device is already open' };
  const tmp = path.join(os.tmpdir(), `gpu-failed-task-${process.pid}.json`);
  const rawText = `SAW ${since}: the model device ${device} failed (${reason}). The system switched off every lane on it, stopped their in-flight calls and asked the model runner to unload. `
    + 'WANTED: find why the GPU failed, bring it back (a node reboot is needed after Xid 154), then switch the lanes back on from the Workers tab. '
    + 'ACCEPTANCE: nvidia-smi opens the device and a lane on it claims work again after the owner switches it on. Repo agent-manager (src/gpu-failure.js).';
  fs.writeFileSync(tmp, JSON.stringify({ rawText, raisedFrom: 'gpu-failure responder (src/gpu-failure.js)' }));
  try {
    const r = spawnSync(process.execPath, [path.join(__dirname, 'queue-adhoc-task.js'), '--title', openTaskTitle(device), '--prompt-context-file', tmp, '--kind', 'friction', '--severity', 'red', '--premium', '--repo-root', REPO],
      { encoding: 'utf8', timeout: 60000, env });
    return r.status === 0 ? { filed: true, note: String(r.stdout || '').trim().slice(0, 200) } : { filed: false, note: `queue-adhoc-task exited ${r.status}: ${String(r.stderr || '').trim().slice(0, 200)}` };
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { /* gone */ }
  }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// The once-only response. Returns {already, state}. Every effect is injected so a test touches no real lane, process, service or queue.
async function respond({ device, reason, source }, deps = {}) {
  const env = deps.env || process.env;
  const now = deps.now ? deps.now() : new Date();
  const log = deps.log || ((m) => console.error(`[gpu-failure] ${m}`));
  const file = stateFile(device, env);
  const state = { device, reason, source, since: now.toISOString(), handlerPid: process.pid, steps: {} };
  fs.mkdirSync(stateDir(env), { recursive: true });
  try {
    fs.writeFileSync(file, `${JSON.stringify(state, null, 1)}\n`, { flag: 'wx' });          // exclusive create: the once-guard
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let prior = null;
    try { prior = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { /* unreadable: treated as a finished state below */ }
    const alive = deps.pidAlive || pidAlive;
    // A response whose process died before it finished (no completedAt) is resumed; a finished or still-running one is left alone.
    if (!prior || prior.completedAt || !prior.handlerPid || alive(prior.handlerPid)) { log(`${device} is already marked failed; nothing more to do`); return { already: true, state: prior }; }
    Object.assign(state, { since: prior.since, handlerPid: process.pid });
    fs.writeFileSync(file, `${JSON.stringify(state, null, 1)}\n`);
  }
  log(`GPU failed since ${state.since}: ${reason} (${device}) -- switching its lanes off`);
  const lanes = deps.lanes || require('./lanes.js').getLanes(env);
  const { workers, reviewers } = lanesOnDevice(device, lanes, env);
  const step = async (name, fn) => {
    try { state.steps[name] = await fn(); } catch (e) { state.steps[name] = { error: e.message }; log(`${name} failed: ${e.message}`); }
  };
  await step('markers', () => workers.map((w) => { setDisabled(w.id, true, env, { reason: 'gpu-failed', gpuFailedSince: state.since, detail: reason }); return w.id; }));
  await step('stopped', () => {
    const pids = deps.pidsDir || pidsDir(env);
    const out = {};
    for (const l of [...workers, ...reviewers]) out[l.id] = stopChildren(readPid(path.join(pids, l.pidFile)), deps);
    return out;
  });
  await step('unload', async () => {
    const out = {};
    for (const w of workers) {
      // io-ok: the device failed, so the model is on the CPU (or about to be); the unload frees that RAM once, through the arbiter's sanctioned per-lane unload (owner order 2026-12-17)
      const unload = deps.unloadLane || require('./gpu-arbiter.js').unloadLane;
      // io-ok: unload once after a GPU failure, through the arbiter (see above)
      out[w.id] = await unload(w.id, { lanes: [{ id: w.id, model: w.model, env: { OLLAMA_URL: w.url, LOCAL_MODEL: w.model } }], post: deps.post, log });
    }
    return out;
  });
  await step('task', async () => (deps.fileTask || realFileTask)(device, reason, state.since, env));
  state.completedAt = (deps.now ? deps.now() : new Date()).toISOString();
  fs.writeFileSync(file, `${JSON.stringify(state, null, 1)}\n`);
  return { already: false, state };
}

function listFailed(env = process.env) {
  try {
    return fs.readdirSync(stateDir(env)).filter((n) => n.endsWith('.json')).map((n) => { try { return JSON.parse(fs.readFileSync(path.join(stateDir(env), n), 'utf8')); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) {
    return [];
  }
}

function isFailed(url, env = process.env) {
  return fs.existsSync(stateFile(deviceKey(url), env));
}

function clearDevice(device, env = process.env) {
  try { fs.unlinkSync(stateFile(device, env)); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

// The owner switched a lane on: when the lane belongs to a failed device, that device's mark goes. Never throws (a broken file must not stop the switch).
function clearForLane(id, env = process.env, lanes = null) {
  try {
    const all = lanes || require('./lanes.js').getLanes(env);
    let cleared = false;
    for (const f of listFailed(env)) {
      if (lanesOnDevice(f.device, all, env).workers.some((w) => w.id === id)) cleared = clearDevice(f.device, env) || cleared;
    }
    return cleared;
  } catch (e) {
    return false;
  }
}

// A lane's failed call: the reason text must look like the server could not be reached (not a 404 or a bad answer), the endpoint must be this machine's, and the
// probe must fail too. Anything else is not a GPU failure and nothing is touched.
const UNREACHABLE_RE = /ECONNREFUSED|ECONNRESET|fetch failed|socket hang up|timed out|ETIMEDOUT/i;
async function reportCall({ endpoint, reason }, deps = {}) {
  const env = deps.env || process.env;
  const device = deviceKey(endpoint);
  const local = deps.localDevice || deviceKey(env.OLLAMA_URL || LOCAL_ENDPOINT);
  if (!UNREACHABLE_RE.test(String(reason || ''))) return { acted: false, note: 'the failure is not a connection failure' };
  if (device !== local) return { acted: false, note: `${device} is not this machine's device; it cannot be probed here` };
  if (isFailed(endpoint, env)) return { acted: false, note: 'already marked failed' };
  const probe = probeFailure((deps.runSmi || realRunSmi)());
  if (!probe) return { acted: false, note: 'nvidia-smi opens the device: the model server is down, not the GPU' };
  const r = await respond({ device, reason: `${probe}; the lane's call failed: ${String(reason).slice(0, 120)}`, source: 'lane-call' }, deps);
  return { acted: !r.already, state: r.state };
}

async function watchKernel(lines, deps = {}) {
  const env = deps.env || process.env;
  const device = deps.localDevice || deviceKey(env.OLLAMA_URL || LOCAL_ENDPOINT);
  for await (const line of lines) {
    const reason = kernelFailure(line);
    if (reason) await respond({ device, reason, source: 'kernel-log' }, deps);
  }
}

module.exports = { kernelFailure, probeFailure, deviceKey, lanesOnDevice, stopChildren, respond, reportCall, watchKernel, isFailed, clearDevice, clearForLane, listFailed, stateDir, stateFile, openTaskExists, openTaskTitle, realFileTask };

if (require.main === module) {
  const args = process.argv.slice(2);
  const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const cmd = args[0];
  (async () => {
    if (cmd === 'report') {
      const r = await reportCall({ endpoint: flag('--endpoint'), reason: flag('--reason') });
      console.error(`[gpu-failure] ${r.acted ? 'responded' : r.note}`);
    } else if (cmd === 'watch-kernel') {
      await watchKernel(require('readline').createInterface({ input: process.stdin }));
    } else if (cmd === 'is-failed') {
      process.exit(isFailed(args[1]) ? 0 : 1);
    } else if (cmd === 'clear') {
      console.log(JSON.stringify(clearDevice(deviceKey(args[1]))));
    } else if (cmd === 'status') {
      console.log(JSON.stringify(listFailed()));
    } else {
      console.error('usage: gpu-failure.js report --endpoint <url> --reason <text> | watch-kernel | is-failed <url> | clear <url> | status');
      process.exit(2);
    }
  })().catch((e) => { console.error(`[gpu-failure] ${e.message}`); process.exit(0); });   // never let this check be the reason a lane tick fails
}
