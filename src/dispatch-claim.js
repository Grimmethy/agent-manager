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
  throw new Error(`dispatch queue lock busy: ${lockPath}`);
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

// Returns the claimed entry, or null when no entry is eligible. Throws if the lock is busy.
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

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const fd = acquireLock(lockPath);
  let reclaimedFrom = null;
  let claimed = null;
  let orphans = [];
  try {
    const reconciled = releaseOrphans(readQueue(), instancesDir, nowMs);
    const entries = reconciled.entries;
    orphans = reconciled.released;
    if (orphans.length > 0) writeQueue(entries);                  // saved even when no entry is eligible below
    // opts.skipTaskIds: task ids this claimer must not take (a node's held list): such entries are passed over without being claimed, so they cost no try and stay for others.
    const skip = new Set(Array.isArray(opts.skipTaskIds) ? opts.skipTaskIds : []);
    const idx = entries.findIndex((entry) => {
      if (skip.has(entry.taskId)) return false;
      if (!Array.isArray(entry.laneTypes)) return false;
      if (!(entry.laneTypes.includes(laneType) || entry.laneTypes.includes('all'))) return false;
      // Lane scope (FF-1/1c): a scoped lane takes only entries its projects / raisedFromPrefix allow.
      if (!taskMatchesScope({ scopeLane: lane, task: entry, instanceId, raisedFromPrefix: opts.raisedFromPrefix, project: entry.project })) return false;
      if (entry.claimedBy === undefined) return true;
      if (heartbeatIsStale(instancesDir, entry.claimedBy, nowMs, opts)) {
        return true;
      }
      return false;
    });
    if (idx === -1) return null;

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
  } finally {
    releaseLock(fd, lockPath);
  }

  for (const o of orphans) appendHistory(historyPath, `released by ${o.claimedBy}: not working it (${o.taskId})`);
  if (reclaimedFrom !== null) {
    appendHistory(historyPath, `reclaimed from ${reclaimedFrom} (heartbeat stale)`);
  }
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
