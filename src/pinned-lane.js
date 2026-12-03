'use strict';

// pinned-lane.js -- pin ONE pending task to an otherwise-off cloud lane: the lane's gateway and switch go on for that task and off again when the task
// has left the lane (owner 2026-12-01: "pin the task to an inactive cloud lane ... activates the lane for that single task"; a cloud lane left on drains the
// account, so the off-again half is the point of this module).
//
// The order of a pin, so a failure half way leaves the lane OFF:
//   1. checks (nothing is changed): the lane is a cloud lane, its own switch is off, no other task is pinned to it, the task is in queue/pending/ and not
//      already pinned to another lane, the lane has a gateway unit;
//   2. write the pin record  (<state>/pinned-lanes/<lane>.json)  -- so settle can always find what to turn off;
//   3. start the gateway (unless it already runs); on failure settle (nothing was switched on yet) and throw;
//   4. stamp `pinnedWorker` on the pending task (local-draft.js deletes it when the lane claims the task, next-claimable-task.js hands a pinned task only
//      to that lane);
//   5. switch the lane ON (src/worker-switch.js setDisabled(lane, false)) -- last, so the lane never sees an unpinned queue.
//
// settlePins() is what makes it temporary. A pin is WAITING while the task is in pending/ stamped for the lane, WORKING while the task file is in
// queue/drafting/<lane>/, and finished otherwise (it left: review, hub split, archived, claimed by another lane, unpinned). A finished pin: switch the lane
// OFF first (it stops claiming), then stop the gateway (only when this pin started it), then delete the record. A gateway that will not stop keeps the record, so the next settle tries
// again; the lane itself is already off. No timer and no count: the only bound is the one task. Nothing here talks to a model.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { setDisabled, isSwitchedOff } = require('./worker-switch.js');
const { laneById } = require('./lanes.js');
const gw = require('./gateway-control.js');
const { readProjects } = require('./pool-projects.js');
const { isDependencySatisfied } = require('./task-sources.js');
const { workerNode, claimableOnNode } = require('./node-affinity.js');

function pinsDir(env = process.env) {
  const o = String(env.AGENT_MANAGER_PINNED_LANES_DIR || '').trim();
  return o || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'pinned-lanes');
}

const LANE_RE = /^worker-[a-z0-9]+$/;
const pinFile = (laneId, env) => path.join(pinsDir(env), `${laneId}.json`);

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function readPin(laneId, env = process.env) { return readJson(pinFile(laneId, env)); }
function listPins(env = process.env) {
  let names = [];
  try { names = fs.readdirSync(pinsDir(env)).filter((n) => /^worker-[a-z0-9]+\.json$/.test(n)); } catch { return []; }
  return names.map((n) => readJson(path.join(pinsDir(env), n))).filter(Boolean);
}

// Where is the pinned task right now: 'waiting' | 'working' | 'left'.
function taskPosition(pin) {
  const q = pin.queueDir;
  const pending = readJson(path.join(q, 'pending', `${pin.taskId}.json`));
  if (pending && pending.pinnedWorker === pin.laneId) return 'waiting';
  if (fs.existsSync(path.join(q, 'drafting', pin.laneId, `${pin.taskId}.json`))) return 'working';
  return 'left';
}

function cloudLane(laneId, env) {
  if (!LANE_RE.test(String(laneId))) throw new Error(`'${laneId}' is not a worker lane id`);
  const lane = laneById(laneId, env);
  if (!lane) throw new Error(`unknown lane: ${laneId}`);
  if (lane.provider !== 'cloud') throw new Error(`${laneId} is not a cloud lane (provider ${lane.provider || 'ollama'}); only a cloud lane is switched on for a pin`);
  return lane;
}

// The pipeline dir of a REGISTERED project (projects.json, pooled or not) whose repo root is `project`; throws naming the reason when there is none.
const realOr = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); } };
function registeredPipelineDir(project, projectsPath) {
  const want = realOr(project);
  const entry = readProjects(projectsPath).find((e) => e && e.repoRoot && e.pipelineDir && realOr(e.repoRoot) === want);
  if (!entry) throw new Error(`project ${project} is not registered in projects.json; the pin is refused`);
  if (!fs.existsSync(path.join(entry.pipelineDir, 'queue'))) throw new Error(`project ${project} is registered but has no queue/ under ${entry.pipelineDir}`);
  return entry.pipelineDir;
}

// opts: { queueDir (required unless project), project (repo root registered in projects.json), projectsPath, env, gateway (the gateway-control API, injectable), now }
function pinTaskToLane(taskId, laneId, opts = {}) {
  const env = opts.env || process.env;
  const g = opts.gateway || gw;
  const pipelineDir = opts.project ? registeredPipelineDir(opts.project, opts.projectsPath || env.AGENT_MANAGER_PROJECTS_PATH) : (opts.queueDir ? path.dirname(opts.queueDir) : null);
  const queueDir = opts.project ? path.join(pipelineDir, 'queue') : opts.queueDir;
  if (!queueDir) throw new Error('queueDir is required (or a registered project)');
  if (!/^[A-Za-z0-9._-]+$/.test(String(taskId || ''))) throw new Error(`'${taskId}' is not a task id`);

  const lane = cloudLane(laneId, env);
  if (!isSwitchedOff(laneId, env)) throw new Error(`${laneId} is already on; a pin is only for a lane that is off (use assign-task for a lane that is running)`);
  if (readPin(laneId, env)) throw new Error(`${laneId} already has a pinned task (${readPin(laneId, env).taskId}); one task per lane`);

  const pendingPath = path.join(queueDir, 'pending', `${taskId}.json`);
  const adhocPath = path.join(queueDir, 'adhoc', `${taskId}.json`);
  let task = readJson(pendingPath);
  let fromAdhoc = false;
  if (!task) {
    task = readJson(adhocPath);
    fromAdhoc = !!task;
  }
  if (!task) throw new Error(`'${taskId}' is not in queue/pending/ (a task that is drafting, reviewed or done cannot be pinned)`);
  if (task.pinnedWorker && task.pinnedWorker !== laneId) throw new Error(`'${taskId}' is already pinned to ${task.pinnedWorker}`);
  // The picker (src/next-claimable-task.js) skips, BEFORE it looks at a pin, every task that is not claimable on the worker's node (a task leased to another node, or an
  // unleased task on a node that is not the ledger owner): a pin on such a task would wait for ever while the lane claims other work. Refuse it here, with the reason,
  // before anything is written. Same rule, same function (src/node-affinity.js).
  if (!claimableOnNode(task, env.AGENT_MANAGER_NODE_ID)) {
    const leased = typeof task.leasedTo === 'string' ? task.leasedTo.trim() : '';
    throw new Error(`'${taskId}' ${leased ? `is leased to node ${leased}` : 'belongs to the ledger owner node'}, but ${laneId} runs on node ${workerNode(env.AGENT_MANAGER_NODE_ID)} and would never claim it: the pin is refused and nothing changes`);
  }
  if (fromAdhoc) {
    // An adhoc task moves to pending only when every dependsOn predecessor is merged; otherwise it stays in adhoc and nothing is written.
    const deps = Array.isArray(task.dependsOn) ? task.dependsOn : [];
    const depsBase = pipelineDir || path.dirname(queueDir);
    const unmet = deps.find((dep) => !isDependencySatisfied(depsBase, dep));
    if (unmet !== undefined) throw new Error(`'${taskId}' is in queue/adhoc/ and dependsOn ${unmet} is not merged yet; the pin is refused and the task stays in adhoc`);
  }

  const unit = g.gatewayUnitFor(lane, env);
  if (!unit) throw new Error(`no cloud-providers gateway unit serves ${laneId} (port of ${lane.ollamaUrl || (lane.env && lane.env.OLLAMA_URL)})`);

  // A gateway that is ALREADY running (the owner left it up) is not ours to stop later: the lane's own switch is what keeps a cloud lane from spending.
  const wasActive = g.isGatewayActive(unit, { env });
  const pin = { taskId, laneId, unit, queueDir, pipelineDir: pipelineDir || path.dirname(queueDir), gatewayStartedByPin: !wasActive, project: opts.project || null, pinnedAt: new Date((opts.now || Date.now)()).toISOString() };
  writeJsonAtomic(pinFile(laneId, env), pin);

  const started = wasActive ? { ok: true } : g.startGateway(unit, { env });
  if (!started.ok) {
    settlePin(pin, { env, gateway: g, force: true });
    throw new Error(`gateway ${unit} did not start: ${started.error || 'unknown'}; the lane stays off`);
  }

  task.pinnedWorker = laneId;
  task.history = Array.isArray(task.history) ? task.history : [];
  task.history.push({ stage: 'operator-assigned', at: pin.pinnedAt, detail: `pinned to cloud lane ${laneId} (gateway ${unit}); the lane is on for this task only` });
  try {
    // An adhoc task is moved: the stamped record is written to queue/pending/ and only then is the adhoc file removed.
    writeJsonAtomic(pendingPath, task);
    if (fromAdhoc) fs.unlinkSync(adhocPath);
  } catch (e) {
    settlePin(pin, { env, gateway: g, force: true });
    throw new Error(`could not stamp the task: ${e.message}; the lane stays off`);
  }

  setDisabled(laneId, false, env);
  return { ...pin, state: 'waiting' };
}

// Settle ONE pin. Returns { settled, gatewayStopped, reason }.
function settlePin(pin, { env = process.env, gateway = gw, force = false } = {}) {
  const position = force ? 'left' : taskPosition(pin);
  if (position !== 'left') return { laneId: pin.laneId, taskId: pin.taskId, settled: false, position };
  setDisabled(pin.laneId, true, env);                       // 1. the lane stops claiming
  const stopped = pin.gatewayStartedByPin === false ? { ok: true } : gateway.stopGateway(pin.unit, { env });   // 2. the gateway goes down (only one this pin started)
  if (!stopped.ok) return { laneId: pin.laneId, taskId: pin.taskId, settled: false, position: 'left', laneOff: true, gatewayStopped: false, error: stopped.error };
  try { fs.unlinkSync(pinFile(pin.laneId, env)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return { laneId: pin.laneId, taskId: pin.taskId, settled: true, position: 'left', laneOff: true, gatewayStopped: true };
}

function settlePins(opts = {}) {
  const env = opts.env || process.env;
  return listPins(env).map((pin) => settlePin(pin, { env, gateway: opts.gateway || gw }));
}

// The operator takes the pin back: clear the stamp when the task is still waiting, then settle at once.
// If the task is already 'working' (in drafting/) AND the lane is off (or we force), release it back to pending
// first -- a task stuck in drafting/ with no live lane cannot be claimed by anyone and is a permanent deadlock.
// Without this, unpin returns {settled:false, position:'working'} and the task sits in drafting/ forever with no
// route to pending/ (the requeue route refuses a drafting task, and the operator cannot reach it from the UI).
function unpinLane(laneId, opts = {}) {
  const env = opts.env || process.env;
  const pin = readPin(laneId, env);
  if (!pin) throw new Error(`${laneId} has no pinned task`);
  const position = taskPosition(pin);
  // If the task is 'working' (in drafting/) and the lane is off, force-release it to pending/ so the pin can actually settle.
  // Otherwise fall through to the existing waiting-path below.
  if (position === 'working') {
    const draftingPath = path.join(pin.queueDir, 'drafting', laneId, `${pin.taskId}.json`);
    const taskFile = readJson(draftingPath);
    if (taskFile) {
      // Only release when the lane is off: if the lane is on, the task is being actively drafted and we should not interfere.
      const off = isSwitchedOff(laneId, env);
      if (off) {
        delete taskFile.pinnedWorker;
        taskFile.history = Array.isArray(taskFile.history) ? taskFile.history : [];
        taskFile.history.push({ stage: 'operator-assigned', at: new Date().toISOString(), detail: `released from drafting/ back to pending/ because lane ${laneId} is off (unpin)` });
        try {
          fs.mkdirSync(path.join(pin.queueDir, 'pending'), { recursive: true });
          fs.writeFileSync(path.join(pin.queueDir, 'pending', `${pin.taskId}.json`), JSON.stringify(taskFile, null, 2));
          fs.unlinkSync(draftingPath);
        } catch (e) { /* best-effort release; pin still attempts to settle */ }
      }
    }
  }
  const taskPath = path.join(pin.queueDir, 'pending', `${pin.taskId}.json`);
  const task = readJson(taskPath);
  if (task && task.pinnedWorker === laneId) {
    delete task.pinnedWorker;
    task.history = Array.isArray(task.history) ? task.history : [];
    task.history.push({ stage: 'operator-assigned', at: new Date().toISOString(), detail: `unpinned from cloud lane ${laneId}` });
    writeJsonAtomic(taskPath, task);
  }
  return settlePin(pin, { env, gateway: opts.gateway || gw, force: false });
}

// Read-only, on-demand lookup of ONE lane's pin. It reads only <state>/pinned-lanes/<lane>.json (no directory scan, no timer, no process spawn).
// Returns the pin when its task is 'waiting' or 'working', and null otherwise (no pin, unreadable pin, or a finished pin).
function waitingOrWorkingPin(laneId, env = process.env) {
  const pin = readPin(laneId, env);
  if (!pin) return null;
  let position;
  try { position = taskPosition(pin); } catch (e) { return null; }
  return position === 'waiting' || position === 'working' ? pin : null;
}

module.exports = { pinsDir, readPin, listPins, taskPosition, pinTaskToLane, settlePin, settlePins, unpinLane, waitingOrWorkingPin };
