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
//   3b. with opts.model (a node's escalation lane, src/node-lane-feed.js): set the lane's model override (dashboard-settings.json workerModelOverrides) and keep the one it
//      replaced on the pin record; settle restores it after the lane is off;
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
const { setWorkerModelOverride } = require('./worker-model-override.js');
const { removeOneShotLane } = require('./one-shot-lane-entries.js');

function pinsDir(env = process.env) {
  const o = String(env.AGENT_MANAGER_PINNED_LANES_DIR || '').trim();
  return o || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'pinned-lanes');
}

const LANE_RE = /^worker-[a-z0-9]+$/;

// A refusal: the pin is turned down for a reason the operator can act on (the CLI maps err.refusal to exit 1). The message is unchanged.
function refusal(message) { const err = new Error(message); err.refusal = true; return err; }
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
  const review = readJson(path.join(q, 'review', `${pin.taskId}.json`));
  if (review && review.pinnedWorker === pin.laneId) return 'waiting';
  if (fs.existsSync(path.join(q, 'drafting', pin.laneId, `${pin.taskId}.json`))) return 'working';
  return 'left';
}

function cloudLane(laneId, env) {
  if (!LANE_RE.test(String(laneId))) throw new Error(`'${laneId}' is not a worker lane id`);
  const lane = laneById(laneId, env);
  if (!lane) throw new Error(`unknown lane: ${laneId}`);
  if (lane.provider !== 'cloud') throw refusal(`${laneId} is not a cloud lane (provider ${lane.provider || 'ollama'}); only a cloud lane is switched on for a pin`);
  return lane;
}

// The pipeline dir of a REGISTERED project (projects.json, pooled or not) whose repo root is `project`; throws naming the reason when there is none.
const realOr = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); } };
function registeredPipelineDir(project, projectsPath) {
  const want = realOr(project);
  const entry = readProjects(projectsPath).find((e) => e && e.repoRoot && e.pipelineDir && realOr(e.repoRoot) === want);
  if (!entry) throw refusal(`project ${project} is not registered in projects.json; the pin is refused`);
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
  if (!isSwitchedOff(laneId, env)) throw refusal(`${laneId} is already on; a pin is only for a lane that is off (use assign-task for a lane that is running)`);
  if (readPin(laneId, env)) throw refusal(`${laneId} already has a pinned task (${readPin(laneId, env).taskId}); one task per lane`);

  const pendingPath = path.join(queueDir, 'pending', `${taskId}.json`);
  const adhocPath = path.join(queueDir, 'adhoc', `${taskId}.json`);
  const reviewPath = path.join(queueDir, 'review', `${taskId}.json`);
  let task = readJson(pendingPath);
  let fromAdhoc = false;
  let fromReview = false;
  if (!task) {
    task = readJson(adhocPath);
    fromAdhoc = !!task;
  }
  if (!task) {
    task = readJson(reviewPath);
    fromReview = !!task;
  }
  if (!task) throw refusal(`'${taskId}' is not in queue/pending/ (a task that is drafting, reviewed or done cannot be pinned)`);
  // A review task's pinnedWorker is a node stamp, not a lane pin: the lane is allowed to claim it.
  // A task stamped for THIS node (pinnedWorker equals AGENT_MANAGER_NODE_ID, set when wok hands a chosen task to the node, src/node-claim.js) is the node's own to pin: the stamp is replaced by the lane.
  const nodeId = String((env && env.AGENT_MANAGER_NODE_ID) || '').trim();
  const stampedForThisNode = nodeId !== '' && task.pinnedWorker === nodeId;
  if (!fromReview && task.pinnedWorker && task.pinnedWorker !== laneId && !stampedForThisNode) throw new Error(`'${taskId}' is already pinned to ${task.pinnedWorker}`);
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
  if (fromReview && task.draftedBy === laneId) {
    throw new Error(`'${taskId}' was drafted by ${laneId}; a pin to that same lane is refused`);
  }

  const unit = g.gatewayUnitFor(lane, env);
  if (!unit) throw refusal(`no cloud-providers gateway unit serves ${laneId} (port of ${lane.ollamaUrl || (lane.env && lane.env.OLLAMA_URL)})`);

  // A gateway that is ALREADY running (the owner left it up) is not ours to stop later: the lane's own switch is what keeps a cloud lane from spending.
  // The guard above refuses a lane that is on, so the lane is off before this pin. Only a dial-set on lane (not built yet) can reach here with it on.
  const wasOnBeforePin = !isSwitchedOff(laneId, env);
  const wasActive = g.isGatewayActive(unit, { env });
  const pin = { taskId, laneId, unit, queueDir, pipelineDir: pipelineDir || path.dirname(queueDir), gatewayStartedByPin: !wasActive, wasOnBeforePin, project: opts.project || null, pinnedAt: new Date((opts.now || Date.now)()).toISOString() };
  if (fromReview) pin.kind = 'review';
  writeJsonAtomic(pinFile(laneId, env), pin);

  const started = wasActive ? { ok: true } : g.startGateway(unit, { env });
  if (!started.ok) {
    settlePin(pin, { env, gateway: g, force: true });
    throw new Error(`gateway ${unit} did not start: ${started.error || 'unknown'}; the lane stays off`);
  }

  // opts.model (a carry stamped for this node names its carryModel, src/node-lane-feed.js): the lane runs that model for this one task. The override it replaces is kept
  // on the pin record, and settlePin puts it back when the task has left (the same switch-back as the overseer's wok carry). The caller checks the gateway lists it.
  if (opts.model) {
    try {
      pin.modelOverride = { model: String(opts.model), previous: setWorkerModelOverride(laneId, opts.model, env) };
      writeJsonAtomic(pinFile(laneId, env), pin);
    } catch (e) {
      settlePin(pin, { env, gateway: g, force: true });
      throw new Error(`could not switch ${laneId} to ${opts.model}: ${e.message}; the lane stays off`);
    }
  }

  task.pinnedWorker = laneId;
  task.history = Array.isArray(task.history) ? task.history : [];
  task.history.push({ stage: 'operator-assigned', at: pin.pinnedAt, detail: `pinned to cloud lane ${laneId} (gateway ${unit}); the lane is on for this task only${pin.modelOverride ? `, on ${pin.modelOverride.model}` : ''}${stampedForThisNode ? `; replaced the stamp for node ${nodeId}` : ''}` });
  try {
    // An adhoc task is moved: the stamped record is written to queue/pending/ and only then is the adhoc file removed.
    // A review task stays in queue/review/: only the stamp is updated.
    const writePath = fromAdhoc ? pendingPath : (fromReview ? reviewPath : pendingPath);
    writeJsonAtomic(writePath, task);
    if (fromAdhoc) fs.unlinkSync(adhocPath);
  } catch (e) {
    settlePin(pin, { env, gateway: g, force: true });
    throw new Error(`could not stamp the task: ${e.message}; the lane stays off`);
  }

  setDisabled(laneId, false, env);
  return { ...pin, state: 'waiting' };
}

// Settle ONE pin. Returns { settled, gatewayStopped, reason }.
// When the pin is settled (task has left the lane), the optional `onSettled`
// callback is invoked with (pin, result) so an external listener can record
// the lifecycle (e.g. src/task-state-hook.js appends to pinned-lane-logs.json).
function settlePin(pin, { env = process.env, gateway = gw, force = false, onSettled } = {}) {
  const position = force ? 'left' : taskPosition(pin);
  if (position !== 'left') return { laneId: pin.laneId, taskId: pin.taskId, settled: false, position };
  // A lane that was already on before the pin (switched on by the dial or the burn manager, not by this one-task pin) stays on and its gateway stays up: it claims its next task.
  // A pin that switched the lane's model (opts.model) puts the override it replaced back; a restore that fails keeps the record, so the next settle tries again.
  const restoreModel = () => {
    if (!pin.modelOverride) return null;
    try { setWorkerModelOverride(pin.laneId, pin.modelOverride.previous || '', env); return null; } catch (e) { return `model switch-back failed: ${e.message}`; }
  };
  if (pin.wasOnBeforePin === true) {
    const restoreError = restoreModel();
    if (restoreError) return { laneId: pin.laneId, taskId: pin.taskId, settled: false, position: 'left', laneOff: false, gatewayStopped: false, error: restoreError };
    try { fs.unlinkSync(pinFile(pin.laneId, env)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    return { laneId: pin.laneId, taskId: pin.taskId, settled: true, position: 'left', laneOff: false, gatewayStopped: false };
  }
  setDisabled(pin.laneId, true, env);                       // 1. the lane stops claiming
  const leftRunning = pin.gatewayStartedByPin === false;     // a gateway that was already up before the pin is not ours to stop, and the answer must not say it was stopped
  const stopped = leftRunning ? { ok: true } : gateway.stopGateway(pin.unit, { env });   // 2. the gateway goes down (only one this pin started)
  if (!stopped.ok) return { laneId: pin.laneId, taskId: pin.taskId, settled: false, position: 'left', laneOff: true, gatewayStopped: false, error: stopped.error };
  const restoreError = restoreModel();                      // 3. the lane's own model again
  if (restoreError) return { laneId: pin.laneId, taskId: pin.taskId, settled: false, position: 'left', laneOff: true, gatewayStopped: !leftRunning, error: restoreError };
  try { fs.unlinkSync(pinFile(pin.laneId, env)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  removeOneShotLane(pin.laneId, { env, pipelineDir: pin.pipelineDir });   // 4. a one-shot lane ends with its task
  const result = { laneId: pin.laneId, taskId: pin.taskId, settled: true, position: 'left', laneOff: true, gatewayStopped: !leftRunning };
  if (typeof onSettled === 'function') onSettled(pin, result);
  return result;
}

function settlePins(opts = {}) {
  const env = opts.env || process.env;
  return listPins(env).map((pin) => settlePin(pin, { env, gateway: opts.gateway || gw, onSettled: opts.onSettled }));
}

// Write (or clear) the pinnedWorker stamp on a task record. When `laneId` is null/undefined the stamp is removed; otherwise it is set to `laneId`.
function writePinnedRecord(taskId, laneId, { queueDir, env = process.env } = {}) {
  if (!queueDir) throw new Error('queueDir is required');
  const pendingPath = path.join(queueDir, 'pending', `${taskId}.json`);
  const adhocPath = path.join(queueDir, 'adhoc', `${taskId}.json`);
  const reviewPath = path.join(queueDir, 'review', `${taskId}.json`);
  let task = readJson(pendingPath);
  let targetPath = pendingPath;
  if (!task) {
    task = readJson(adhocPath);
    if (task) targetPath = adhocPath;
  }
  if (!task) {
    task = readJson(reviewPath);
    if (task) targetPath = reviewPath;
  }
  if (!task) throw new Error(`'${taskId}' is not in queue/pending/, queue/adhoc/ or queue/review/`);
  if (laneId == null) {
    delete task.pinnedWorker;
  } else {
    task.pinnedWorker = laneId;
  }
  task.history = Array.isArray(task.history) ? task.history : [];
  writeJsonAtomic(targetPath, task);
  return { taskId, laneId, path: targetPath };
}

// Append a history event to a lane's history file under <instancesDir>/<laneId>/history.json.
function addHistory(laneId, event, { instancesDir, env = process.env } = {}) {
  if (!laneId) throw new Error('laneId is required');
  const dir = instancesDir || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'instances');
  const laneDir = path.join(dir, laneId);
  fs.mkdirSync(laneDir, { recursive: true });
  const file = path.join(laneDir, 'history.json');
  let events = [];
  if (fs.existsSync(file)) {
    try { events = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { events = []; }
  }
  if (!Array.isArray(events)) events = [];
  events.push(event);
  fs.writeFileSync(file, JSON.stringify(events, null, 2) + '\n');
  return { laneId, event };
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
  return settlePin(pin, { env, gateway: opts.gateway || gw, force: false, onSettled: opts.onSettled });
}

// Unpin a task by taskId (and optional laneId). Handles the stale-record-stamp case: when the
// task record carries a pinnedWorker stamp but no lane holds a pin for it, the stamp is stripped
// via writePinnedRecord and a history row is added via addHistory. When the lane does hold the
// pin, the existing pin-clear + lane-switch-off path is preserved. When the task is unknown the
// existing 404/409 behavior is preserved.
function unpin(taskId, laneId, opts = {}) {
  const env = opts.env || process.env;
  const queueDir = opts.queueDir;
  if (!queueDir) throw new Error('queueDir is required');

  // Locate the task record (pending, adhoc, or review).
  const pendingPath = path.join(queueDir, 'pending', `${taskId}.json`);
  const adhocPath = path.join(queueDir, 'adhoc', `${taskId}.json`);
  const reviewPath = path.join(queueDir, 'review', `${taskId}.json`);
  let task = readJson(pendingPath);
  let taskPath = pendingPath;
  if (!task) {
    task = readJson(adhocPath);
    if (task) taskPath = adhocPath;
  }
  if (!task) {
    task = readJson(reviewPath);
    if (task) taskPath = reviewPath;
  }
  if (!task) throw new Error(`'${taskId}' is not in queue/pending/, queue/adhoc/ or queue/review/`);

  // If the task has no pinnedWorker stamp, nothing to do.
  if (!task.pinnedWorker) return { cleared: 'none' };

  const stampedLane = task.pinnedWorker;

  // If a specific laneId was provided, validate it matches the stamp (or is the lane that holds the pin).
  if (laneId != null) {
    if (laneId !== stampedLane) {
      throw new Error(`'${taskId}' is stamped for ${stampedLane}, not ${laneId}`);
    }
  } else {
    laneId = stampedLane;
  }

  // Check if the lane holds a pin for this task.
  const pin = readPin(laneId, env);
  if (!pin || pin.taskId !== taskId) {
    // Stale record stamp: the task has pinnedWorker but the lane holds no pin.
    writePinnedRecord(taskId, null, { queueDir });
    addHistory(laneId, {
      stage: 'unpinned',
      at: new Date().toISOString(),
      detail: `unpinned: stale record stamp (lane ${laneId} held no pin)`,
    }, { instancesDir: opts.instancesDir });
    return { cleared: `stale record stamp on ${taskId} (lane ${laneId} held no pin)` };
  }

  // Normal unpin: lane holds the pin. Clear both, switch lane off.
  delete task.pinnedWorker;
  task.history = Array.isArray(task.history) ? task.history : [];
  task.history.push({ stage: 'operator-assigned', at: new Date().toISOString(), detail: `unpinned from cloud lane ${laneId}` });
  writeJsonAtomic(taskPath, task);
  const settled = settlePin(pin, { env, gateway: opts.gateway || gw, force: false });
  return { cleared: `lane ${laneId} pin cleared`, settled };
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

// The task record of taskId in some lane's queue/drafting/<lane>/ (used by checkOnly only). null when none.
function findDraftingTask(queueDir, taskId) {
  let lanes = [];
  try { lanes = fs.readdirSync(path.join(queueDir, 'drafting')); } catch { return null; }
  for (const lane of lanes) {
    const t = readJson(path.join(queueDir, 'drafting', lane, `${taskId}.json`));
    if (t) return t;
  }
  return null;
}

// Operator assignment to a RUNNING lane (assign-task route): writes the lane's pin record only. The lane is already on, so it starts no gateway and flips no
// switch; wasOnBeforePin keeps settlePin from switching it off when the task leaves. Refusals come back as { ok:false, reason } and nothing is written.
// A repeat assignment of the SAME task to the same lane is accepted (it rewrites the record).
function assignRunningLane(taskId, laneId, opts = {}) {
  const env = opts.env || process.env;
  const refuse = (reason) => ({ ok: false, reason });
  if (!LANE_RE.test(String(laneId))) return refuse(`'${laneId}' is not a worker lane id`);
  const lane = laneById(laneId, env);
  if (!lane) return refuse(`unknown lane: ${laneId}`);
  if (lane.enabled === false || lane.provider === 'script') return refuse(`${laneId} is switched off or a script lane and cannot run a task`);
  if (isSwitchedOff(laneId, env)) return refuse(`${laneId} is switched off and cannot run a task`);
  if (!/^[A-Za-z0-9._-]+$/.test(String(taskId || ''))) return refuse(`'${taskId}' is not a task id`);
  const existing = readPin(laneId, env);
  if (existing && existing.taskId !== taskId) return refuse(`${laneId} already has a pin for ${existing.taskId}`);
  if (!opts.queueDir) return refuse('queueDir is required');
  // checkOnly (the assign route's check, run before it relocates or kills anything): a task a lane has claimed is checked where it sits in that lane's drafting/.
  const task = readJson(path.join(opts.queueDir, 'pending', `${taskId}.json`)) || (opts.checkOnly ? findDraftingTask(opts.queueDir, taskId) : null);
  if (!task) return refuse(`'${taskId}' is not in queue/pending/`);
  if (!claimableOnNode(task, env.AGENT_MANAGER_NODE_ID)) return refuse(`'${taskId}' is not claimable on this node`);
  if (opts.checkOnly) return { ok: true, checked: true };
  const pin = { taskId, laneId, unit: null, queueDir: opts.queueDir, pipelineDir: path.dirname(opts.queueDir), gatewayStartedByPin: false, wasOnBeforePin: true, project: opts.project || null, pinnedAt: new Date((opts.now || Date.now)()).toISOString() };
  writeJsonAtomic(pinFile(laneId, env), pin);
  return { ok: true, pin };
}

module.exports = { pinsDir, readPin, listPins, taskPosition, pinTaskToLane, assignRunningLane, settlePin, settlePins, unpinLane, unpin, writePinnedRecord, addHistory, waitingOrWorkingPin };
