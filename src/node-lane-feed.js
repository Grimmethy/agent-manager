'use strict';

// Node lane feed (node lane feeder 3/3): a node pins each task that wok stamped for it (src/node-stamp-task.js) to a free cloud lane, one task per lane, from the heartbeat event.
// A task is "stamped for this node" when it sits in <pipelineDir>/queue/pending or queue/adhoc with leasedTo and pinnedWorker both equal to this node's id, or with leasedTo this node,
// no pinnedWorker and a carryModel (a carry whose stamp a lane release cleared, 2026-12-10) (the claim copies the stamp
// along, src/node-claim.js). A lane is free when it is a cloud lane, switched off, and has no pin record. pinTaskToLane (src/pinned-lane.js, which accepts the node's own stamp) switches
// the lane on for that one task and settlePins switches it off again when the task has left; nothing here switches a lane on by itself, touches a lane that is on or already pinned, or
// pins a task that is not stamped for this node.
//   feedLanes({ env, pipelineDir, pin, settle, lanes, isOff, readPin, now, fs, servedModels, escalationCap, listPins }) -> Promise<{ fed: [{ taskId, laneId, model? }], skipped: [{ taskId, laneId?, reason }] }>
// Escalation lanes (owner 2026-12-09): a stamped task whose record names a carryModel (a carry the overseer sent to this node) is pinned with that model, so the lane runs it for that one
// task and settle switches it back (src/pinned-lane.js opts.model). The lane's gateway must list the model in GET <ollamaUrl>/api/tags first; when it does not (or does not answer) the
// pin is refused with that reason and the lane is dropped for this call, like any other refused pin.
// One lane per carry, up to the node's cap (owner 2026-12-09): opts.escalationCap is the node's concurrencyCap from this heartbeat's registry reply. Carry pins in flight are
// the pin records that switched a model (modelOverride); a carry is pinned only while fewer than the cap are in flight, and not at all when the cap is unknown (the registry
// did not answer). A carry held by the cap keeps its lane free for the next task. escalationCounts() is what the heartbeat reports, so wok can tell whether a carry fits.
//   escalationCounts({ env, lanes, isOff, readPin, listPins }) -> { inFlight, freeLanes }
//   gatewaysPlanLimit({ env, lanes, fetchHealth }) -> the first planLimit marker a cloud lane's gateway shows in GET <ollamaUrl>/health ({ window, resetsAt, ... }), else null.
//     All of a node's gateways share one subscription, so one marker means the plan is spent; wok must not send a carry there (owner 2026-12-09, carries go to grimm first).
//     A gateway that does not answer counts as no marker (2 s bound each). A marker whose resetsAt has passed is stale and skipped: the gateway clears its marker only
//     after its next successful call, so an idle lane kept a 'five-hour limit' from 2026-11-25 until 2026-12-10 and blocked every carry to the node.
// settle runs first. Tasks are taken oldest first; each pairs with the next free lane. A refused pin skips that task AND drops that lane for this call (a lane-level refusal such as a missing
// gateway must not be tried again for every task); the next heartbeat tries again. Nothing throws. One audit line per pin or skip goes to <pipelineDir>/instances/lane-feed.log.
// No timers: the heartbeat is the trigger, and it only calls this when AGENT_MANAGER_LANE_FEED is exactly 'on'.

const nodeFs = require('fs');
const path = require('path');
const pinnedLane = require('./pinned-lane');
const lanesModule = require('./lanes');
const workerSwitch = require('./worker-switch');

const FOLDERS = ['pending', 'adhoc'];
const LOG_FILE = 'lane-feed.log';

const MODEL_RE = /^[A-Za-z0-9._:-]+$/;
const TAGS_TIMEOUT_MS = 5000;

// The model names a lane's gateway serves (GET <ollamaUrl>/api/tags); throws when it does not answer.
async function gatewayModels(lane) {
  const url = String((lane && (lane.ollamaUrl || (lane.env && lane.env.OLLAMA_URL))) || '').replace(/\/+$/, '');
  if (!url) throw new Error(`no gateway url for ${lane && lane.id}`);
  const res = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(TAGS_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`gateway ${url} answered HTTP ${res.status}`);
  const body = await res.json();
  return (body && Array.isArray(body.models) ? body.models : []).map((m) => String((m && (m.name || m.model)) || '')).filter(Boolean);
}

function stampedTasks(fs, pipelineDir, nodeId) {
  const found = [];
  for (const folder of FOLDERS) {
    const dir = path.join(pipelineDir, 'queue', folder);
    let names;
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch (e) {
      continue;
    }
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        const task = JSON.parse(fs.readFileSync(file, 'utf8'));
        // An escalation the node holds (leasedTo this node, carryModel set) whose stamp a lane release cleared is still this node's to feed
        // (2026-12-10: a restart drain and lane switch-offs left carries in pending with no pinnedWorker; the feed skipped them for good while
        // they held the node's cap, and wok counted them as drafting). A task pinned to anything else (a lane, another worker) is not.
        const carry = typeof task.carryModel === 'string' && task.carryModel.trim() !== '';
        if (task && task.leasedTo === nodeId && (task.pinnedWorker === nodeId || (!task.pinnedWorker && carry))) {
          const carryModel = typeof task.carryModel === 'string' ? task.carryModel.trim() : '';
          found.push({ taskId: name.replace(/\.json$/, ''), mtimeMs: fs.statSync(file).mtimeMs, carryModel });
        }
      } catch (e) {
        // an unreadable record is not ours to feed
      }
    }
  }
  return found.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

// Carry pins in flight and cloud lanes free for one right now (switched off, no pin record).
function escalationCounts(opts = {}) {
  const env = opts.env || process.env;
  const isOff = opts.isOff || ((id) => workerSwitch.isSwitchedOff(id, env));
  const readPin = opts.readPin || ((id) => pinnedLane.readPin(id, env));
  const listPins = opts.listPins || (() => pinnedLane.listPins(env));
  const inFlight = listPins().filter((p) => p && p.modelOverride).length;
  const freeLanes = (opts.lanes ? opts.lanes() : lanesModule.getLanes(env)).filter((lane) => lane && lane.provider === 'cloud' && isOff(lane.id) && !readPin(lane.id)).length;
  return { inFlight, freeLanes };
}

const HEALTH_TIMEOUT_MS = 2000;
async function defaultFetchHealth(url) {
  const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
  return res.ok ? res.json() : null;
}

async function gatewaysPlanLimit(opts = {}) {
  const env = opts.env || process.env;
  const fetchHealth = opts.fetchHealth || defaultFetchHealth;
  const nowMs = (opts.now || Date.now)();
  const urls = [...new Set((opts.lanes ? opts.lanes() : lanesModule.getLanes(env))
    .filter((lane) => lane && lane.provider === 'cloud')
    .map((lane) => String(lane.ollamaUrl || (lane.env && lane.env.OLLAMA_URL) || '').replace(/\/+$/, ''))
    .filter(Boolean))];
  for (const url of urls) {
    let body = null;
    try { body = await fetchHealth(url); } catch (e) { body = null; }
    if (!body || !body.planLimit || typeof body.planLimit !== 'object') continue;
    const resetsAt = Date.parse(body.planLimit.resetsAt);
    if (Number.isFinite(resetsAt) && resetsAt <= nowMs) continue;
    return body.planLimit;
  }
  return null;
}

async function feedLanes(opts = {}) {
  const env = opts.env || process.env;
  const fs = opts.fs || nodeFs;
  const { pipelineDir } = opts;
  const nodeId = String(env.AGENT_MANAGER_NODE_ID || '').trim();
  const out = { fed: [], skipped: [] };
  if (!nodeId || !pipelineDir) return out;
  const nowMs = (opts.now || Date.now)();
  const audit = (line) => {
    try {
      fs.mkdirSync(path.join(pipelineDir, 'instances'), { recursive: true });
      fs.appendFileSync(path.join(pipelineDir, 'instances', LOG_FILE), `${new Date(nowMs).toISOString()} ${line}\n`);
    } catch (e) {
      // an audit that cannot be written must not stop the feed
    }
  };
  try {
    (opts.settle || (() => pinnedLane.settlePins({ env })))();
    const isOff = opts.isOff || ((id) => workerSwitch.isSwitchedOff(id, env));
    const readPin = opts.readPin || ((id) => pinnedLane.readPin(id, env));
    const pin = opts.pin || ((taskId, laneId, o) => pinnedLane.pinTaskToLane(taskId, laneId, o));
    const servedModels = opts.servedModels || gatewayModels;
    const cap = Number(opts.escalationCap);
    let inFlight = (opts.listPins ? opts.listPins() : pinnedLane.listPins(env)).filter((p) => p && p.modelOverride).length;
    const free = (opts.lanes ? opts.lanes() : lanesModule.getLanes(env))
      .filter((lane) => lane && lane.provider === 'cloud' && isOff(lane.id) && !readPin(lane.id));
    for (const { taskId, carryModel } of stampedTasks(fs, pipelineDir, nodeId)) {
      if (free.length === 0) break;
      if (carryModel && !(Number.isInteger(cap) && cap > 0)) {
        out.skipped.push({ taskId, reason: 'the node\'s concurrencyCap is unknown (no registry reply this heartbeat); a carry waits for the next heartbeat' });
        audit(`held ${taskId}: concurrencyCap unknown`);
        continue;
      }
      if (carryModel && inFlight >= cap) {
        out.skipped.push({ taskId, reason: `${inFlight} carries in flight, the node's concurrencyCap is ${cap}; it waits for one to finish` });
        audit(`held ${taskId}: ${inFlight} of ${cap} carries in flight`);
        continue;
      }
      const lane = free.shift();
      const laneId = lane.id;
      try {
        if (carryModel) {
          if (!MODEL_RE.test(carryModel)) throw new Error(`carryModel '${carryModel.slice(0, 60)}' is not a model name; the pin is refused`);
          let served;
          try { served = await servedModels(lane); } catch (e) { throw new Error(`the gateway of ${laneId} did not list its models (${(e && e.message) || e}); the pin is refused`); }
          if (!served.includes(carryModel)) throw new Error(`the gateway of ${laneId} serves ${served.join(', ') || 'nothing'}, not ${carryModel}; the pin is refused`);
        }
        pin(taskId, laneId, { env, queueDir: path.join(pipelineDir, 'queue'), ...(carryModel ? { model: carryModel } : {}) });
        if (carryModel) inFlight += 1;
        out.fed.push(carryModel ? { taskId, laneId, model: carryModel } : { taskId, laneId });
        audit(`pinned ${taskId} -> ${laneId}${carryModel ? ` on ${carryModel}` : ''}`);
      } catch (e) {
        const reason = String((e && e.message) || e).slice(0, 200);
        out.skipped.push({ taskId, laneId, reason });
        audit(`skipped ${taskId} (lane ${laneId} dropped for this call): ${reason}`);
      }
    }
  } catch (e) {
    out.skipped.push({ taskId: null, reason: String((e && e.message) || e).slice(0, 200) });
    audit(`error: ${out.skipped[out.skipped.length - 1].reason}`);
  }
  return out;
}

module.exports = { feedLanes, stampedTasks, gatewayModels, escalationCounts, gatewaysPlanLimit, LOG_FILE };
