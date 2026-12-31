'use strict';

// Single owner for moving and updating task records in the queue folders.
// Every call resolves the record's CURRENT folder itself (never trusts a passed path),
// writes only if the record is still there, and moves by hard-link + unlink (or rename on
// filesystems without hard links) so an existing destination is never clobbered.
// Nothing here uses timers: every change happens on a caller's move()/update().

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { QUEUE_STATES, readJsonSafe } = require('./task-anywhere');
const { acquire, release, taskMoveLockKey } = require('./single-flight-lock');

const HARDLINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV']);
const VOLATILE_KEYS = new Set(['history', 'updatedAt', 'heartbeat', 'pinnedWorker', 'lastOutcome']);

// Volatile = explicit list above, or any claim/lease timestamp field (e.g. claimedAt, leaseExpiresAt).
function isVolatile(key) {
  if (VOLATILE_KEYS.has(key)) return true;
  return /claim|lease/i.test(key) && /(at|time|until|expires|timestamp)$/i.test(key);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = canonical(value[k]);
    return out;
  }
  return value;
}

// Hash of the record with history, volatile fields and lastOutcome removed.
function fingerprint(record) {
  const kept = {};
  for (const k of Object.keys(record || {})) if (!isVolatile(k)) kept[k] = record[k];
  return crypto.createHash('sha256').update(JSON.stringify(canonical(kept))).digest('hex');
}

// True only when both records are objects with identical content, history included.
// Unreadable or missing content is never proven equal, so it returns false (P-4).
function sameRecord(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function readdirSafe(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function requirePipelineDir(opts) {
  if (!opts || !opts.pipelineDir) throw new Error('queue-owner: opts.pipelineDir is required');
  return opts.pipelineDir;
}

function checkId(taskId) {
  if (typeof taskId !== 'string' || !taskId || path.basename(taskId) !== taskId || taskId === '.' || taskId === '..') {
    throw new Error('queue-owner: invalid taskId');
  }
}

// Same precedence as src/task-anywhere.js findTaskAnywhere, but returns the file path too.
function candidateDirs(pipelineDir) {
  const q = path.join(pipelineDir, 'queue');
  const out = [];
  const drafting = path.join(q, 'drafting');
  for (const lane of readdirSafe(drafting)) {
    if (lane.isDirectory()) out.push({ state: 'drafting', dir: path.join(drafting, lane.name) });
  }
  for (const s of QUEUE_STATES) out.push({ state: s, dir: path.join(q, s) });
  out.push({ state: 'adhoc', dir: path.join(q, 'adhoc') });
  out.push({ state: 'derived', dir: path.join(q, 'derived') });
  out.push({ state: 'archived', dir: path.join(q, 'done', '_archived_no_action') });
  const archive = path.join(q, 'done', '_archived');
  const months = readdirSafe(archive).filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
  for (const m of months) out.push({ state: 'archived', dir: path.join(archive, m) });
  return out;
}

// Resolve the record's current location by scanning every queue folder.
// Returns { data, state, path } or null.
function find(taskId, opts) {
  checkId(taskId);
  const pipelineDir = requirePipelineDir(opts);
  // opts.from (a state name) restricts the lookup to that one state; without it every folder is scanned.
  const from = opts.from;
  for (const { state, dir } of candidateDirs(pipelineDir)) {
    if (from && state !== from) continue;
    const file = path.join(dir, `${taskId}.json`);
    const data = readJsonSafe(file);
    if (data) return { data, state, path: file };
  }
  return null;
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

// Place src at dst without overwriting an existing dst. Throws EEXIST if dst exists,
// ENOENT if src has gone.
function placeNoClobber(src, dst) {
  try {
    fs.linkSync(src, dst);
  } catch (e) {
    if (e.code === 'EEXIST' || e.code === 'ENOENT' || !HARDLINK_UNSUPPORTED.has(e.code)) throw e;
    // Filesystem without hard links: check-then-rename (not atomic against a concurrent creator).
    if (fs.existsSync(dst)) {
      const err = new Error(`EEXIST: ${dst}`);
      err.code = 'EEXIST';
      throw err;
    }
    fs.renameSync(src, dst);
    return;
  }
  fs.unlinkSync(src);
}

// apply-task.sh's move_task_file_locked takes the same lock (key move.<id>) around every
// rename of a task record. Holding it here means apply's move and this history write cannot
// interleave, and the existence re-check below means a record that has gone is never recreated.
function taskMoveInstancesDir(pipelineDir) {
  return process.env.AGENT_MANAGER_INSTANCES_DIR || path.join(pipelineDir, 'instances');
}

// Run fn while holding the move.<id> lock. Throws (and never calls fn) when the lock cannot be taken.
// fn must be synchronous: the lock is released in finally, before any returned promise settles.
// Do not nest another move-lock acquire for the same task inside fn; the production writeTask
// in src/task-sources.js does not take this lock, so it is safe to call inside fn.
function withTaskMoveLock(pipelineDir, taskId, fn) {
  const handle = acquire(taskMoveInstancesDir(pipelineDir), taskMoveLockKey(taskId), { skipPriorityBackoff: true });
  try {
    return fn();
  } finally {
    release(handle);
  }
}

// Returns true only if the entry was written. If the lock cannot be acquired within its bound,
// or the record is gone, nothing is written and false is returned.
function appendHistory(file, entry, pipelineDir, taskId, beforeWrite) {
  let handle;
  try {
    handle = acquire(taskMoveInstancesDir(pipelineDir), taskMoveLockKey(taskId), { skipPriorityBackoff: true });
  } catch (e) {
    return false;
  }
  try {
    if (!fs.existsSync(file)) return false;
    const rec = readJsonSafe(file);
    if (!rec) return false;
    rec.history = Array.isArray(rec.history) ? [...rec.history, entry] : [entry];
    if (typeof beforeWrite === 'function') beforeWrite();
    // Re-check right before the write: writeJsonAtomic renames a new file into place, so writing a gone path would recreate it.
    if (!fs.existsSync(file)) return false;
    writeJsonAtomic(file, rec);
    return true;
  } finally {
    release(handle);
  }
}

// Incoming record (not identical to the destination's) is copied to queue/clash/<taskId>.clash.
// The source is deliberately LEFT IN PLACE: the source may be the only copy of an approved record,
// and a clash must never delete it. A history line is appended to the existing destination record.
// Returns { quarantine, historyWritten }; historyWritten=false means the history line was not written.
function quarantine(loc, dst, toState, pipelineDir, taskId, beforeHistoryWrite) {
  const clashDir = path.join(pipelineDir, 'queue', 'clash');
  fs.mkdirSync(clashDir, { recursive: true });
  let qpath = path.join(clashDir, `${taskId}.clash`);
  if (fs.existsSync(qpath)) qpath = path.join(clashDir, `${taskId}-${Date.now()}.clash`);
  writeJsonAtomic(qpath, loc.data);
  const setAside = path.basename(qpath);
  const historyWritten = appendHistory(dst, {
    type: 'clash',
    stage: 'clash',
    detail: `incoming copy set aside as queue/clash/${setAside}`,
    at: new Date().toISOString(),
    taskId,
    from: loc.state,
    to: toState,
    quarantine: qpath,
  }, pipelineDir, taskId, beforeHistoryWrite);
  return { quarantine: qpath, historyWritten };
}

// Replace an existing record's content in place, under the same move.<id> lock appendHistory uses.
// Writes only if the file is still present; a file that has gone (or a lock that cannot be taken)
// writes nothing and returns false, so a rename can never recreate a record at its old path.
function replaceExisting(file, data, pipelineDir, taskId) {
  let handle;
  try {
    handle = acquire(taskMoveInstancesDir(pipelineDir), taskMoveLockKey(taskId), { skipPriorityBackoff: true });
  } catch (e) {
    return false;
  }
  try {
    if (!fs.existsSync(file)) return false;
    writeJsonAtomic(file, data);
    return true;
  } finally {
    release(handle);
  }
}

// One notice line per set-aside file, appended to queue/loop-notices.jsonl (the notice file the
// existing review and loop checks already write). Returns false instead of throwing, so a failed
// notice never hides the clash result or the set-aside file.
function writeClashNotice(pipelineDir, taskId, fromState, toState, qpath) {
  try {
    const entry = { type: 'clash-set-aside', taskId, from: fromState, to: toState, quarantine: qpath, at: new Date().toISOString() };
    fs.appendFileSync(path.join(pipelineDir, 'queue', 'loop-notices.jsonl'), JSON.stringify(entry) + '\n');
    return true;
  } catch (e) {
    return false;
  }
}

// Move a record to queue/<toState>/<taskId>.json. Returns { moved, reason, ... }.
// reason: gone | not-in-from | already-there | moved-elsewhere | raced | clash
// opts.from (optional state name): only the record in that state is looked up and moved.
function move(taskId, toState, opts) {
  checkId(taskId);
  const pipelineDir = requirePipelineDir(opts);
  if (!QUEUE_STATES.includes(toState)) throw new Error(`queue-owner: unknown target state ${toState}`);
  const loc = find(taskId, opts);
  if (!loc) return { moved: false, reason: opts.from ? 'not-in-from' : 'gone' };
  if (loc.state === toState) return { moved: false, reason: 'already-there' };

  const dstDir = path.join(pipelineDir, 'queue', toState);
  fs.mkdirSync(dstDir, { recursive: true });
  const dst = path.join(dstDir, `${taskId}.json`);
  try {
    placeNoClobber(loc.path, dst);
    return { moved: true, from: loc.state, to: toState };
  } catch (e) {
    if (e.code === 'ENOENT') return { moved: false, reason: 'moved-elsewhere' };
    if (e.code !== 'EEXIST') throw e;
  }

  const existing = readJsonSafe(dst);
  if (sameRecord(existing, loc.data)) {
    // Another writer already placed this identical record; drop our duplicate source.
    fs.rmSync(loc.path, { force: true });
    return { moved: false, reason: 'raced' };
  }
  const set = quarantine(loc, dst, toState, pipelineDir, taskId, opts.beforeHistoryWrite);
  const noticeWritten = writeClashNotice(pipelineDir, taskId, loc.state, toState, set.quarantine);
  return { moved: false, reason: 'clash', ...set, noticeWritten };
}

// Patch a record in place. Writes only if the record is still at its location (and at
// opts.expectedState when given). With opts.outcome, sets lastOutcome = { fingerprint, outcome, at }.
function update(taskId, patch, opts) {
  checkId(taskId);
  requirePipelineDir(opts);
  const loc = find(taskId, opts);
  if (!loc) return { updated: false, reason: opts.from ? 'not-in-from' : 'gone' };
  if (opts.expectedState && loc.state !== opts.expectedState) {
    return { updated: false, reason: 'moved-elsewhere', state: loc.state };
  }
  const next = { ...loc.data, ...(patch || {}) };
  if (opts.outcome !== undefined) {
    // Record lastOutcome only when the record's fingerprint differs from the one stored by the
    // previous lastOutcome. Writes to lastOutcome happen only here.
    const fp = fingerprint(next);
    const prev = loc.data.lastOutcome && loc.data.lastOutcome.fingerprint;
    if (fp !== prev) {
      next.lastOutcome = {
        fingerprint: fp,
        outcome: opts.outcome,
        at: opts.at || new Date().toISOString(),
      };
    }
  }
  // Locked replace-only-if-present: a record moved or deleted since find() is never recreated.
  if (!replaceExisting(loc.path, next, opts.pipelineDir, taskId)) return { updated: false, reason: 'moved-elsewhere' };
  return { updated: true, state: loc.state, record: next };
}

module.exports = { find, move, update, fingerprint, placeNoClobber, withTaskMoveLock };
