'use strict';

// dispatchClaimNext (FF-2/2a): atomically claim the first eligible entry from the
// dispatch queue for one lane. Named dispatchClaimNext so it never clashes with
// src/node-claim.js claimNext.
//
// Runs only when a lane calls it. No timer, no polling loop, no sleep.
// Lock: an exclusive-create lock file next to the queue file (dispatch-queue.lock).
// If the lock is already held, the call throws rather than returning null, so a busy
// lock is never mistaken for "no eligible entry". A lock file older than LOCK_STALE_MS
// is treated as left behind by a dead process and removed once.

const fs = require('fs');
const path = require('path');
const { readQueue, writeQueue, queuePath } = require('./dispatch-queue-store');
const { STALE_HEARTBEAT_SECONDS } = require('./heartbeat-thresholds');
const { sharedInstancesDir } = require('./instances-dir');
const { loadNodes } = require('./node-registry');
const { laneById } = require('./lanes');
const { taskMatchesScope } = require('./lane-scope-filter');

const LOCK_STALE_MS = 60 * 1000;
const LOCK_FILE = 'dispatch-queue.lock';
const HISTORY_FILE = 'dispatch-queue-history.log';

function stateDirFor(opts) {
  // Default: same directory as the queue file, so tests that point
  // AGENT_MANAGER_DISPATCH_QUEUE at a temp file keep lock and history there too.
  return path.dirname(queuePath());
}

function resolveInstancesDir(opts) {
  if (opts.instancesDir) return opts.instancesDir;
  return sharedInstancesDir(opts.pipelineDir || process.env.AGENT_MANAGER_PIPELINE_DIR || stateDirFor(opts));
}

function acquireLock(lockPath) {
  const tryOpen = () => fs.openSync(lockPath, 'wx');
  try {
    return tryOpen();
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  // Held. Remove it only if it is clearly abandoned, then try exactly once more.
  let age = 0;
  try {
    age = Date.now() - fs.statSync(lockPath).mtimeMs;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (age > LOCK_STALE_MS) {
    try { fs.unlinkSync(lockPath); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    try {
      return tryOpen();
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  const busy = new Error(`dispatch queue lock busy: ${lockPath}`);
  busy.code = 'DISPATCH_LOCK_BUSY';
  throw busy;
}

function releaseLock(fd, lockPath) {
  try { fs.closeSync(fd); } catch (_) { /* already closed */ }
  try { fs.unlinkSync(lockPath); } catch (err) { if (err.code !== 'ENOENT') throw err; }
}

// The registry's lastSeen for a node id (a node such as grimm has no instance heartbeat file on wok), or null when the id is not registered or the registry cannot be read.
function registryLastSeen(id, env) {
  try {
    const node = loadNodes(env)[id];
    return node && typeof node.lastSeen === 'string' ? node.lastSeen : null;
  } catch (_) {
    return null;
  }
}

// An instance heartbeat file wins when it exists: unreadable or unparseable counts as stale. When there is NO file for the claimant, the node registry's lastSeen
// for that id keeps the claim alive (opts.nodeLastSeen(id) replaces the lookup in tests); an id found in neither place is stale.
function heartbeatIsStale(instancesDir, claimedBy, nowMs, opts = {}) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(instancesDir, `${claimedBy}.json`), 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') return true;
    const lookup = typeof opts.nodeLastSeen === 'function' ? opts.nodeLastSeen : (id) => registryLastSeen(id, opts.env || process.env);
    const seen = Date.parse(lookup(claimedBy));
    if (Number.isNaN(seen)) return true;
    return nowMs - seen > STALE_HEARTBEAT_SECONDS * 1000;
  }
  let hb;
  try {
    hb = JSON.parse(raw);
  } catch (_) {
    return true;
  }
  const t = Date.parse(hb && hb.lastHeartbeat);
  if (Number.isNaN(t)) return true;
  return nowMs - t > STALE_HEARTBEAT_SECONDS * 1000;
}

// A claim older than this whose claimant instance is not working the task is orphaned (2026-12-05: 27 entries held by the idle script lane worker-uiconf, 11 of them at the top of the queue,
// never given back because the lane heartbeat was fresh). Only a lane instance file that carries a status is judged; a claimant with no instance file (a node) is left to its own held list.
const ORPHAN_CLAIM_GRACE_SECONDS = 600;

function readInstance(instancesDir, id) {
  try {
    const inst = JSON.parse(fs.readFileSync(path.join(instancesDir, `${id}.json`), 'utf8'));
    return inst && typeof inst === 'object' && typeof inst.status === 'string' ? inst : null;
  } catch (_) {
    return null;
  }
}

// Pure: -> { entries, released: [{ taskId, claimedBy }] }. An entry is released when it is claimed, its claimedAt parses and is older than the grace, and its claimant is a lane instance that is not
// 'working' or whose currentTaskId is not this task. Never throws.
function releaseOrphans(entries, instancesDir, nowMs) {
  const released = [];
  const next = entries.map((entry) => {
    if (entry.claimedBy === undefined) return entry;
    const at = Date.parse(entry.claimedAt);
    if (Number.isNaN(at) || nowMs - at <= ORPHAN_CLAIM_GRACE_SECONDS * 1000) return entry;
    const inst = readInstance(instancesDir, entry.claimedBy);
    if (!inst) return entry;
    if (inst.status === 'working' && inst.currentTaskId === entry.taskId) return entry;
    released.push({ taskId: entry.taskId, claimedBy: entry.claimedBy });
    const { claimedBy, claimedAt, takenAt, ...rest } = entry;
    return rest;
  });
  return { entries: next, released };
}

function appendHistory(historyPath, line) {
  fs.mkdirSync(path.dirname(historyPath), { recursive: true });
  fs.appendFileSync(historyPath, `${line}\n`);
}

// A claimant that can never work a dispatch entry (2026-12-08: the script lanes worker-tuner and worker-uiconf took the top entries every tick,
// held them until the orphan release, then took them again). Dispatch entries are pipeline tasks (adhoc and hub pieces). Refused: a script lane
// (provider 'script' / script:true), and a non-cloud lane whose taskClasses allowlist does not include 'adhoc' (cloud lanes ignore their list,
// see src/lanes.js laneAllowsSource). An id with no lane in the registry (a node such as grimm) is not refused here. Pure; never throws.
function cannotWorkDispatch(lane) {
  if (!lane || typeof lane !== 'object') return false;
  if (lane.script === true || lane.provider === 'script') return true;
  if (lane.provider === 'cloud') return false;
  return Array.isArray(lane.taskClasses) && !lane.taskClasses.includes('adhoc');
}

function lookupLane(instanceId, opts) {
  try {
    return typeof opts.laneLookup === 'function' ? opts.laneLookup(instanceId) : laneById(instanceId);
  } catch (_) {
    return null;
  }
}

// FF-40: a claim pass announces the urgent work it left behind as task_stalled (src/queue-events.js). Urgent = pinned by the owner, critical, or carrying the
// overseer's 'critical slot' reason. Premium priority does not count. Nothing here may change the claim result or throw out of dispatchClaimNext.
const STALL_RECORD_FILE = 'task-stalled-announced.json';
const STALL_STAGE = 'unclaimed';
const REASON_SKIP_LIST = "passed over: on this lane's skip list";
const REASON_BELOW_NON_URGENT = 'passed over: below a task that is not critical or pinned';

// The critical list and the pins. An unreadable file (or a throwing injected source) counts as empty. opts.criticalList and opts.pins replace the reads in tests.
function readUrgentInputs(opts, pipelineDir) {
  const asList = (v) => (Array.isArray(v) ? v : []);
  let list = [];
  try {
    const src = opts.criticalList;
    if (typeof src === 'function') list = asList(src());
    else if (src !== undefined) list = asList(src);
    else if (pipelineDir) list = asList(require('./critical-state.js').readCriticalList(pipelineDir));
  } catch (_) { list = []; }
  let pins = [];
  try {
    pins = opts.pins !== undefined ? asList(opts.pins) : asList(require('./work-queue-pins.js').readPins(opts.env || process.env));
  } catch (_) { pins = []; }
  return { list, pins };
}

function isUrgentEntry(entry, urgent) {
  try {
    if (!entry || typeof entry.taskId !== 'string') return false;
    if (urgent.pins.some((p) => p && p.id === entry.taskId)) return true;
    if (urgent.list.length && require('./critical-state.js').isCritical({ id: entry.taskId }, urgent.list)) return true;
    return typeof entry.reason === 'string' && entry.reason.includes('critical slot');
  } catch (_) { return false; }
}

// A question entry: a person or chat is waiting on it (the question writer's id prefix 'question-', or its reason). Never throws; false on any error.
function isQuestionEntry(entry) {
  try {
    if (!entry || typeof entry !== 'object') return false;
    if (typeof entry.taskId === 'string' && entry.taskId.startsWith('question-')) return true;
    return typeof entry.reason === 'string' && entry.reason.includes('question: a person or chat is waiting');
  } catch (_) { return false; }
}

// The same lane checks the claim applies (laneTypes and scope). A skipped entry whose owner is still working on it is not stalled: the owner will take it. 'held' is the claimant itself (live while it calls); 'pinned' and 'leased' are judged by the owner on the record (node-claim findDispatchRecord). Any failure answers false, so the entry is announced as before.
function isOwnerLive(id, ctx) {
  return !heartbeatIsStale(ctx.instancesDir, id, ctx.nowMs, ctx.opts);
}
function ownerStillWorking(entry, ctx) {
  try {
    const why = ctx.reasons.get(entry.taskId);
    if (why === undefined) return false;
    if (why === 'held') return isOwnerLive(ctx.instanceId, ctx);
    let owner = why === 'pinned' ? entry.pinnedWorker : entry.leasedTo;
    if (typeof owner !== 'string' || !owner) {
      const found = require('./node-claim.js').findDispatchRecord(entry.taskId, { project: entry.project, pipelineDirs: ctx.pipelineDirs });
      if (!found) return false;
      owner = why === 'pinned' ? found.record.pinnedWorker : found.record.leasedTo;
    }
    if (typeof owner !== 'string' || !owner) return false;
    return isOwnerLive(owner, ctx);
  } catch (_) { return false; }
}

function laneCouldRun(entry, laneType, lane, instanceId, opts, skipCtx) {
  if (!Array.isArray(entry.laneTypes)) return false;
  if (!(entry.laneTypes.includes(laneType) || entry.laneTypes.includes('all'))) return false;
  if (!taskMatchesScope({ scopeLane: lane, task: entry, instanceId, raisedFromPrefix: opts.raisedFromPrefix, project: entry.project })) return false;
  return !ownerStillWorking(entry, skipCtx);
}

// Unclaimed urgent entries this lane could have run, in a pass that took a non-urgent entry or nothing. -> [{ taskId, project, stage, reason }]. Never throws.
function leftBehindUrgent(entries, couldRun, urgent, skip) {
  try {
    const out = [];
    for (const entry of entries) {
      if (entry.claimedBy !== undefined) continue;
      if (!isUrgentEntry(entry, urgent)) continue;
      if (!couldRun(entry)) continue;
      out.push({ taskId: entry.taskId, project: entry.project, stage: STALL_STAGE, reason: skip.has(entry.taskId) ? REASON_SKIP_LIST : REASON_BELOW_NON_URGENT });
    }
    return out;
  } catch (_) { return []; }
}

// The dedupe record: { taskId: { stage, reason } } of the last announced task_stalled per task. Under stateDirFor(opts), next to the queue.
function readStallRecord(stateDir) {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(stateDir, STALL_RECORD_FILE), 'utf8'));
    return rec && typeof rec === 'object' && !Array.isArray(rec) ? rec : {};
  } catch (_) { return {}; }
}

function writeStallRecord(stateDir, record) {
  try {
    const file = path.join(stateDir, STALL_RECORD_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`);
    fs.renameSync(tmp, file);
  } catch (_) { /* best-effort: the worst case is one repeated announcement */ }
}

// Runs after the lock is released. A left-behind task whose (stage, reason) is not the last announced one gets one task_stalled through opts.append (default
// src/queue-events.js append) into its project's pipeline. A throw is logged as 'task_stalled not written' and that task is not recorded. Never throws.
function announceLeftBehind(stall, opts, stateDir, historyPath) {
  if (!stall || !stall.unclaimed) return;
  try {
    const { leftBehind, record, unclaimed } = stall;
    const next = {};
    for (const id of Object.keys(record)) if (unclaimed.has(id)) next[id] = record[id];
    for (const row of leftBehind) {
      const prior = record[row.taskId];
      if (prior && prior.stage === row.stage && prior.reason === row.reason) continue;
      try {
        const registered = require('./dispatch-enqueue.js').resolveRegisteredProject(row.project, opts);
        if (!registered) {
          appendHistory(historyPath, `task_stalled not written (${row.taskId}): unregistered project`);
          continue;
        }
        const append = typeof opts.append === 'function' ? opts.append : require('./queue-events.js').append;
        append(registered.pipelineDir, { type: 'task_stalled', taskId: row.taskId, stage: row.stage, reason: row.reason });
        next[row.taskId] = { stage: row.stage, reason: row.reason };
      } catch (err) {
        try { appendHistory(historyPath, `task_stalled not written (${row.taskId}): ${err.message}`); } catch (_) { /* the log is best-effort */ }
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(record)) writeStallRecord(stateDir, next);
  } catch (_) { /* never affects the claim */ }
}

// Returns the claimed entry, or null when no entry is eligible. Throws if the lock is busy.
// opts.onlyTaskId (string): the candidate set is only that queue entry, and only when it is unclaimed; a missing, held or unclaimable target returns null with no write.
// opts.urgentOnly (true): only an entry that is pinned, critical or in a critical slot (isUrgentEntry) is a candidate. A miss changes no claim.
// A claimant lane that cannot work dispatch entries (cannotWorkDispatch) gets null at once: no lock taken, the queue untouched.
// opts.laneLookup(id) replaces the lanes-registry lookup in tests.
// A lane whose model host is paused (src/host-pause.js) gets null at once as well.
function dispatchClaimNext(instanceId, laneType, opts = {}) {
  if (!instanceId || typeof instanceId !== 'string') throw new TypeError('dispatchClaimNext: instanceId required');
  if (!laneType || typeof laneType !== 'string') throw new TypeError('dispatchClaimNext: laneType required');
  const lane = lookupLane(instanceId, opts);
  if (cannotWorkDispatch(lane)) return null;
  // rx580 FF-3: a lane whose model host (lanes.json "node") reports its site in use claims nothing: no lock taken, the queue untouched.
  // opts.hostPause(nodeId) replaces the registry read in tests.
  if (lane && lane.node && (typeof opts.hostPause === 'function' ? opts.hostPause(lane.node) : require('./host-pause').hostPause(lane.node, opts.env || process.env))) return null;

  const stateDir = stateDirFor(opts);
  const lockPath = opts.lockPath || path.join(stateDir, LOCK_FILE);
  const historyPath = opts.historyPath || path.join(stateDir, HISTORY_FILE);
  const instancesDir = resolveInstancesDir(opts);
  const nowMs = opts.now != null ? opts.now : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  // opts.onlyTaskId: a restricted claim takes only that one entry, and only when it is unclaimed (never a stale-heartbeat takeover). A miss writes nothing.
  const restricted = typeof opts.onlyTaskId === 'string';
  const urgentOnly = opts.urgentOnly === true;

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const fd = acquireLock(lockPath);
  let reclaimedFrom = null;
  let claimed = null;
  let orphans = [];
  let stall = null;
  try {
    const reconciled = releaseOrphans(readQueue(), instancesDir, nowMs);
    const entries = reconciled.entries;
    orphans = reconciled.released;
    if (orphans.length > 0 && !restricted) writeQueue(entries);                  // saved even when no entry is eligible below
    // opts.skipTaskIds: task ids this claimer must not take (a node's held list): such entries are passed over without being claimed, so they cost no try and stay for others.
    const skip = new Set(Array.isArray(opts.skipTaskIds) ? opts.skipTaskIds : []);
    const pipelineDir = opts.pipelineDir || process.env.AGENT_MANAGER_PIPELINE_DIR;
    const urgent = readUrgentInputs(opts, pipelineDir);
    const idx = entries.findIndex((entry) => {
      if (skip.has(entry.taskId)) return false;
      if (urgentOnly && !isUrgentEntry(entry, urgent)) return false;
      if (restricted && entry.taskId !== opts.onlyTaskId) return false;
      if (!Array.isArray(entry.laneTypes)) return false;
      if (!(entry.laneTypes.includes(laneType) || entry.laneTypes.includes('all'))) return false;
      // Lane scope (FF-1/1c): a scoped lane takes only entries its projects / raisedFromPrefix allow.
      if (!taskMatchesScope({ scopeLane: lane, task: entry, instanceId, raisedFromPrefix: opts.raisedFromPrefix, project: entry.project })) return false;
      if (entry.claimedBy === undefined) return true;
      if (restricted) return false;
      if (heartbeatIsStale(instancesDir, entry.claimedBy, nowMs, opts)) {
        return true;
      }
      return false;
    });
    // FF-40: the urgent entries this lane could have run and this pass did not take. Read under the lock; announced after it (announceLeftBehind).
    const tookUrgent = idx !== -1 && isUrgentEntry(entries[idx], urgent);
    // A pass that takes a question announces nothing, the same as one that takes an urgent entry (a person is already waiting on the question).
    const tookQuestion = idx !== -1 && isQuestionEntry(entries[idx]);
    const announceNothing = tookUrgent || tookQuestion;
    const pipelineDirs = [opts.pipelineDir || process.env.AGENT_MANAGER_PIPELINE_DIR].filter(Boolean);
    const skipCtx = { reasons: opts.skipTaskReasons instanceof Map ? opts.skipTaskReasons : new Map(), instanceId, instancesDir, nowMs, opts, pipelineDirs };
    stall = {
      leftBehind: announceNothing || restricted ? [] : leftBehindUrgent(entries, (entry) => laneCouldRun(entry, laneType, lane, instanceId, opts, skipCtx), urgent, skip),
      record: readStallRecord(stateDir),
      unclaimed: null,
    };
    if (idx === -1) {
      if (restricted) orphans = [];   // a restricted miss writes nothing, so no orphan was released
      stall.unclaimed = new Set(entries.filter((e) => e.claimedBy === undefined).map((e) => e.taskId));
    } else {
      const current = entries[idx];
      if (current.claimedBy !== undefined) reclaimedFrom = current.claimedBy;
      claimed = Object.assign({}, current, {
        claimedBy: instanceId,
        claimedAt: nowIso,
        takenAt: nowIso,
      });
      const next = entries.slice();
      next[idx] = claimed;
      writeQueue(next);
      stall.unclaimed = new Set(next.filter((e) => e.claimedBy === undefined).map((e) => e.taskId));
    }
  } finally {
    releaseLock(fd, lockPath);
  }

  for (const o of orphans) appendHistory(historyPath, `released by ${o.claimedBy}: not working it (${o.taskId})`);
  if (reclaimedFrom !== null) {
    appendHistory(historyPath, `reclaimed from ${reclaimedFrom} (heartbeat stale)`);
  }
  announceLeftBehind(stall, opts, stateDir, historyPath);
  return claimed;
}

// Releases every orphaned claim now (see releaseOrphans), under the same lock as a claim. Returns the number released; 0 writes nothing. Throws if the lock is busy.
function releaseOrphanedClaims(opts = {}) {
  const stateDir = stateDirFor(opts);
  const lockPath = opts.lockPath || path.join(stateDir, LOCK_FILE);
  const historyPath = opts.historyPath || path.join(stateDir, HISTORY_FILE);
  const instancesDir = resolveInstancesDir(opts);
  const nowMs = opts.now != null ? opts.now : Date.now();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const fd = acquireLock(lockPath);
  let released = [];
  try {
    const reconciled = releaseOrphans(readQueue(), instancesDir, nowMs);
    released = reconciled.released;
    if (released.length > 0) writeQueue(reconciled.entries);
  } finally {
    releaseLock(fd, lockPath);
  }
  for (const o of released) appendHistory(historyPath, `released by ${o.claimedBy}: not working it (${o.taskId})`);
  return released.length;
}

// Gives back every entry for taskId that `claimant` holds: clears claimedBy, claimedAt and takenAt, under the same lock as a claim. Returns the number of entries changed;
// 0 (nothing written) when the task has no entry or the entries are held by someone else. Throws if the lock is busy.
function dispatchRelease(taskId, claimant, opts = {}) {
  if (!taskId || typeof taskId !== 'string') throw new TypeError('dispatchRelease: taskId required');
  if (!claimant || typeof claimant !== 'string') throw new TypeError('dispatchRelease: claimant required');
  const stateDir = stateDirFor(opts);
  const lockPath = opts.lockPath || path.join(stateDir, LOCK_FILE);
  const historyPath = opts.historyPath || path.join(stateDir, HISTORY_FILE);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const fd = acquireLock(lockPath);
  let changed = 0;
  try {
    const next = readQueue().map((entry) => {
      if (entry.taskId !== taskId || entry.claimedBy !== claimant) return entry;
      changed += 1;
      const { claimedBy, claimedAt, takenAt, ...rest } = entry;
      return rest;
    });
    if (changed > 0) writeQueue(next);
  } finally {
    releaseLock(fd, lockPath);
  }
  if (changed > 0) appendHistory(historyPath, `released by ${claimant}`);
  return changed;
}

// A node reports which tasks it has in flight (adhoc, pending, drafting, outbox). Every claim of `claimant` that is older than the grace and whose task is not in that list is released, under the claim lock.
// Returns the released task ids (the caller clears wok's leasedTo stamp and records node blocks). Never releases a claim of another claimant. Throws if the lock is busy.
function releaseUnheldNodeClaims(claimant, inFlight, opts = {}) {
  if (!claimant || typeof claimant !== 'string') throw new TypeError('releaseUnheldNodeClaims: claimant required');
  const keep = new Set(Array.isArray(inFlight) ? inFlight : []);
  const stateDir = stateDirFor(opts);
  const lockPath = opts.lockPath || path.join(stateDir, LOCK_FILE);
  const historyPath = opts.historyPath || path.join(stateDir, HISTORY_FILE);
  const nowMs = opts.now != null ? opts.now : Date.now();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const fd = acquireLock(lockPath);
  const released = [];
  try {
    const next = readQueue().map((entry) => {
      if (entry.claimedBy !== claimant || keep.has(entry.taskId)) return entry;
      const at = Date.parse(entry.claimedAt);
      if (Number.isNaN(at) || nowMs - at <= ORPHAN_CLAIM_GRACE_SECONDS * 1000) return entry;
      released.push(entry.taskId);
      const { claimedBy, claimedAt, takenAt, ...rest } = entry;
      return rest;
    });
    if (released.length > 0) writeQueue(next);
  } finally {
    releaseLock(fd, lockPath);
  }
  for (const id of released) appendHistory(historyPath, `released by ${claimant}: not in flight on the node (${id})`);
  return released;
}

// heartbeatIsStale and resolveInstancesDir are exported so src/dispatch-hold.js judges a claim by the same rule (no second copy of the arithmetic).
// acquireLock, releaseLock, appendHistory, LOCK_FILE and HISTORY_FILE are shared with src/dispatch-enqueue.js (FF-11), so an enqueue and a claim use one lock and one log.
module.exports = { dispatchClaimNext, cannotWorkDispatch, dispatchRelease, releaseOrphanedClaims, releaseUnheldNodeClaims, ORPHAN_CLAIM_GRACE_SECONDS, heartbeatIsStale, resolveInstancesDir, acquireLock, releaseLock, appendHistory, LOCK_FILE, HISTORY_FILE };
