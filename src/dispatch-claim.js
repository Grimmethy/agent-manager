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

// A missing, unreadable, or unparseable heartbeat counts as stale.
function heartbeatIsStale(instancesDir, claimedBy, nowMs) {
  let hb;
  try {
    hb = JSON.parse(fs.readFileSync(path.join(instancesDir, `${claimedBy}.json`), 'utf8'));
  } catch (_) {
    return true;
  }
  const t = Date.parse(hb && hb.lastHeartbeat);
  if (Number.isNaN(t)) return true;
  return nowMs - t > STALE_HEARTBEAT_SECONDS * 1000;
}

function appendHistory(historyPath, line) {
  fs.mkdirSync(path.dirname(historyPath), { recursive: true });
  fs.appendFileSync(historyPath, `${line}\n`);
}

// Returns the claimed entry, or null when no entry is eligible. Throws if the lock is busy.
function dispatchClaimNext(instanceId, laneType, opts = {}) {
  if (!instanceId || typeof instanceId !== 'string') throw new TypeError('dispatchClaimNext: instanceId required');
  if (!laneType || typeof laneType !== 'string') throw new TypeError('dispatchClaimNext: laneType required');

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
  try {
    const entries = readQueue();
    const idx = entries.findIndex((entry) => {
      if (!Array.isArray(entry.laneTypes)) return false;
      if (!(entry.laneTypes.includes(laneType) || entry.laneTypes.includes('all'))) return false;
      if (entry.claimedBy === undefined) return true;
      if (heartbeatIsStale(instancesDir, entry.claimedBy, nowMs)) {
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

  if (reclaimedFrom !== null) {
    appendHistory(historyPath, `reclaimed from ${reclaimedFrom} (heartbeat stale)`);
  }
  return claimed;
}

module.exports = { dispatchClaimNext };
