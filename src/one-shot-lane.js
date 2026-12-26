'use strict';

// one-shot-lane.js -- start a NEW lane for exactly one task on a named model, and remove it when the task has left (owner 2026-12-19: "An escalation should
// always start a lane immediately. No more looking for a spot in a pool."). Nothing is looked for, reused or waited on, and there is no limit on how many
// run at once.
//
// The order, so a failure half way leaves nothing behind:
//   1. write a one-shot lane entry (src/one-shot-lane-entries.js) that borrows the gateway address of a configured cloud lane;
//   2. switch that new lane off, then pin the task to it (src/pinned-lane.js pinTaskToLane switches it on for this task only);
//   3. run a detached runner: one pin-only worker tick for the lane (scripts/local-worker.sh <lane> --once), then settle;
//   4. answer started:true once the task is drafting on the new lane. Otherwise (tick ended, or 60 s passed) undo all of it.
//
// CLI (how another machine starts a lane over ssh; one JSON line on stdout, exit 1 when refused):
//   node src/one-shot-lane.js start <taskId> <model> [--project <repoRoot>]
//   node src/one-shot-lane.js cancel <taskId>
//   node src/one-shot-lane.js run <laneId>          (internal: the detached runner)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { getLanes } = require('./lanes.js');
const { oneShotDir, removeOneShotLane, ONE_SHOT_ID_RE } = require('./one-shot-lane-entries.js');
const { pinTaskToLane, settlePin, readPin, listPins, writePinnedRecord, addHistory } = require('./pinned-lane.js');
const { setDisabled, readPause } = require('./worker-switch.js');
const { registeredProjects, poolEnvFor } = require('./pool-projects.js');
const gw = require('./gateway-control.js');

const REPO = path.resolve(__dirname, '..');
const START_LIMIT_MS = 60 * 1000;
const POLL_MS = 500;

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); } };

const homeInstancesDir = (env) => env.AGENT_MANAGER_INSTANCES_DIR || path.join(env.AGENT_MANAGER_PIPELINE_DIR || env.AGENT_MANAGER_REPO_ROOT || REPO, 'instances');

// The environment the tick runs in: the task's project, the new lane's own variables, and pin-only so it can take no other task.
function tickEnv(lane, project, env) {
  const out = { ...env };
  if (project) {
    const entry = registeredProjects({ projectsPath: env.AGENT_MANAGER_PROJECTS_PATH || undefined }).find((p) => real(p.repoRoot) === real(project));
    if (entry) {
      // Heartbeats go to the HOME instances dir, as for a borrowed tick: the watchdog's orphan check and the Workers tab read only that one.
      const { set, unset } = poolEnvFor(entry, homeInstancesDir(env));
      for (const k of unset) delete out[k];
      Object.assign(out, set);
    }
  }
  return { ...out, ...lane.env, AGENT_MANAGER_INSTANCE_ID: lane.id, LOCAL_WORKER_PIN_ONLY: '1' };
}

// The lane's log: the same file the tick's own $LOG_FILE is (scripts/local-worker.sh), so what the runner and the tick print is not lost.
function laneLog(laneId, env) {
  const dir = env.HOME_LOGS || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'logs');
  return path.join(dir, `local-worker-${laneId}.log`);
}

// -> an append fd on the lane's log, or 'ignore' when it cannot be opened: a log that fails never stops a start.
function openLaneLog(laneId, env) {
  try {
    fs.mkdirSync(path.dirname(laneLog(laneId, env)), { recursive: true });
    return fs.openSync(laneLog(laneId, env), 'a');
  } catch { return 'ignore'; }
}

function note(laneId, env, text) {
  try { fs.appendFileSync(laneLog(laneId, env), `${new Date().toISOString()} [one-shot ${laneId}] ${text}\n`); } catch { /* the answer still says it */ }
}

function spawnRunner(laneId, env) {
  const fd = openLaneLog(laneId, env);
  const child = spawn(process.execPath, [__filename, 'run', laneId], { cwd: REPO, env, detached: true, stdio: ['ignore', fd, fd] });
  if (fd !== 'ignore') fs.closeSync(fd);
  child.unref();
  let exited = false;
  child.on('exit', () => { exited = true; });
  child.on('error', () => { exited = true; });
  return {
    exited: () => exited,
    // Kill the runner's own process group. A pid of 1 or less would signal far more than our child, so it is never signalled.
    kill: (killFn = process.kill) => { if (child.pid > 1) { try { killFn(-child.pid, 'SIGTERM'); } catch { /* already gone */ } } },
  };
}

// The models a lane's gateway lists (GET <url>/api/tags). Bounded: a gateway that does not answer in 5 s serves nothing.
async function gatewayModels(url) {
  const res = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(5000) });
  const body = await res.json();
  return (body && Array.isArray(body.models) ? body.models : []).map((m) => String((m && (m.name || m.model)) || ''));
}

// The gateway address a new lane borrows. Each configured cloud lane names a gateway unit, but a lane can name a unit that is not installed (the first lane on the
// primary machine does, so every start failed there), and a gateway that does not list the model runs its own model without saying so. So: the first RUNNING gateway
// that lists the model; else the first stopped one whose unit file is installed (the pin starts it); else none.
async function gatewayUrl(env, gateway, model, listModels) {
  const stopped = [];
  for (const lane of getLanes(env)) {
    if (lane.provider !== 'cloud' || lane.oneShot) continue;
    const unit = gateway.gatewayUnitFor(lane, env);
    if (!unit) continue;
    const url = lane.env.OLLAMA_URL;
    if (!gateway.isGatewayActive(unit, { env })) { stopped.push({ unit, url }); continue; }
    try { if ((await listModels(url)).includes(model)) return url; } catch { /* does not answer: not this one */ }
  }
  const idle = stopped.find((s) => fs.existsSync(path.join(gw.unitDir(env), s.unit)));
  return idle ? idle.url : null;
}

function writeEntry(model, url, env, now) {
  const dir = oneShotDir(env);
  fs.mkdirSync(dir, { recursive: true });
  for (let n = now(); ; n += 1) {
    const laneId = `worker-once${n}`;
    try {
      fs.writeFileSync(path.join(dir, `${laneId}.json`), `${JSON.stringify({ gpu: 'cloud', ollamaUrl: url, model })}\n`, { flag: 'wx' });
      return laneId;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
}

// Take a one-shot lane down: end its pin (or just delete it when it never got one) and clear the stamp so the task can be claimed again.
function removeLane(laneId, taskId, { env, queueDir, gateway, reason }) {
  const pin = readPin(laneId, env);
  if (pin) settlePin(pin, { env, gateway, force: true });
  removeOneShotLane(laneId, { env, pipelineDir: pin && pin.pipelineDir, instancesDir: homeInstancesDir(env) });
  note(laneId, env, `removed: ${reason}`);
  const dir = (pin && pin.queueDir) || queueDir;
  if (!dir || !taskId) return;
  const drafting = path.join(dir, 'drafting', laneId, `${taskId}.json`);
  if (fs.existsSync(drafting)) fs.renameSync(drafting, path.join(dir, 'pending', `${taskId}.json`));
  for (const stage of ['pending', 'adhoc', 'review']) {
    const file = path.join(dir, stage, `${taskId}.json`);
    let task;
    try { task = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (task.pinnedWorker === laneId) writePinnedRecord(taskId, null, { queueDir: dir, env });
    addHistory(file, 'operator-assigned', `one-shot lane ${laneId} removed: ${reason}`);
    return;
  }
}

// Returns { started, reason, laneId }. Never throws for a refusal: the reason says why and the task is left as it was.
async function startOneShotLane({ taskId, model, queueDir, project, env = process.env, deps = {} }) {
  const d = {
    gateway: gw, pin: pinTaskToLane, spawnRunner, now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)), limitMs: START_LIMIT_MS, listModels: gatewayModels, ...deps,
  };
  const refuse = (reason, laneId = null) => ({ started: false, reason, laneId });
  if (!taskId || !model) return refuse('a task id and a model are required');
  if ((readPause('node', env) && !readPause('node', env).lanes?.length) || readPause('global', env)) return refuse('this machine is paused');
  const url = await gatewayUrl(env, d.gateway, model, d.listModels);
  if (!url) return refuse(`no cloud gateway on this machine serves ${model}`);

  const laneId = writeEntry(model, url, env, d.now);
  let pin;
  try {
    setDisabled(laneId, true, env);
    pin = d.pin(taskId, laneId, { env, queueDir, project, gateway: d.gateway });
  } catch (e) {
    removeOneShotLane(laneId, { env });
    return refuse(e.message, laneId);
  }

  const lane = getLanes(env).find((l) => l.id === laneId);
  const runner = d.spawnRunner(laneId, tickEnv(lane, project, env));
  const drafting = path.join(pin.queueDir, 'drafting', laneId, `${taskId}.json`);
  // Claimed = the task is drafting on this lane, or the pin is gone AND the task has left the waiting folders. A missing pin alone is not a claim: the runner
  // removes the pin when its tick took nothing, and that was answered as started (2026-12-20).
  const waiting = () => ['pending', 'adhoc'].some((stage) => fs.existsSync(path.join(pin.queueDir, stage, `${taskId}.json`)));
  const started = () => fs.existsSync(drafting) || (!readPin(laneId, env) && !waiting());
  const deadline = d.now() + d.limitMs;
  while (d.now() < deadline) {
    if (started()) return { started: true, reason: null, laneId };
    if (runner.exited() || !readPin(laneId, env)) break;
    await d.sleep(POLL_MS);   // bounded wait for the claim: at most limitMs, then the lane is undone
  }
  if (started()) return { started: true, reason: null, laneId };
  const ended = runner.exited() || !readPin(laneId, env);
  const reason = ended ? `the lane ended without taking the task (see ${laneLog(laneId, env)})` : `the task was not drafting within ${Math.round(d.limitMs / 1000)} seconds`;
  runner.kill();
  removeLane(laneId, taskId, { env, queueDir: pin.queueDir, gateway: d.gateway, reason });
  return refuse(reason, laneId);
}

function cancelOneShotLane(taskId, { env = process.env, gateway = gw } = {}) {
  const pin = listPins(env).find((p) => p.taskId === taskId && ONE_SHOT_ID_RE.test(p.laneId));
  if (!pin) return { cancelled: false, reason: 'no one-shot lane holds this task', laneId: null };
  removeLane(pin.laneId, taskId, { env, queueDir: pin.queueDir, gateway, reason: 'cancelled' });
  return { cancelled: true, reason: null, laneId: pin.laneId };
}

// The detached runner: one tick, then end the lane. Nothing runs the lane after this tick, so a task the tick left waiting OR still drafting goes back to the queue.
function runLane(laneId, { env = process.env, gateway = gw, tick = (id) => spawnSync('bash', [path.join(REPO, 'scripts', 'local-worker.sh'), id, '--once'], { cwd: REPO, env, stdio: 'inherit' }) } = {}) {
  tick(laneId);
  const pin = readPin(laneId, env);
  if (!pin) { removeOneShotLane(laneId, { env }); return { settled: true }; }
  const result = settlePin(pin, { env, gateway });
  if (result.settled) return result;
  const why = { waiting: 'the tick ended without taking the task', working: 'the tick ended with the task unfinished' }[result.position];
  if (why) removeLane(laneId, pin.taskId, { env, queueDir: pin.queueDir, gateway, reason: why });
  return result;
}

async function main(argv) {
  const [verb, a, b] = argv;
  const at = argv.indexOf('--project');
  const project = at >= 0 ? argv[at + 1] : null;
  if (verb === 'run' && ONE_SHOT_ID_RE.test(String(a))) { runLane(a); return 0; }
  let out;
  if (verb === 'start' && a && b) {
    const queueDir = project ? undefined : path.join(process.env.AGENT_MANAGER_PIPELINE_DIR || REPO, 'queue');
    out = await startOneShotLane({ taskId: a, model: b, queueDir, project });
  } else if (verb === 'cancel' && a) {
    out = cancelOneShotLane(a);
  } else {
    console.error('usage: one-shot-lane.js start <taskId> <model> [--project <repoRoot>] | cancel <taskId>');
    return 2;
  }
  console.log(JSON.stringify(out));
  return out.started || out.cancelled ? 0 : 1;
}

module.exports = { startOneShotLane, cancelOneShotLane, runLane, spawnRunner, tickEnv, gatewayUrl, gatewayModels };

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.log(JSON.stringify({ started: false, reason: e.message })); process.exitCode = 1; });
