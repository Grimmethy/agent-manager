'use strict';

// Sole owner of profession state: the on/off switch and lane count per profession.
// Every write goes through writeJsonAtomicSync. Invalid input or a failed write returns
// ok:false with a reason and keeps lastGoodCount. The state path is read from
// AGENT_MANAGER_PROFESSION_STATE_PATH at call time. This module has no timers.
const fs = require('fs');
const { writeJsonAtomicSync } = require('./atomic-write.js');

function defaultEntry() {
  return { on: true, count: 0, lastGoodCount: 0, updatedAt: null };
}

function entryOf(all, profession) {
  const e = all[profession];
  if (!e || typeof e !== 'object') return defaultEntry();
  return {
    on: typeof e.on === 'boolean' ? e.on : true,
    count: Number.isInteger(e.count) && e.count >= 0 ? e.count : 0,
    lastGoodCount: Number.isInteger(e.lastGoodCount) && e.lastGoodCount >= 0 ? e.lastGoodCount : 0,
    updatedAt: typeof e.updatedAt === 'number' ? e.updatedAt : null,
    ...(e.lastRefusal && typeof e.lastRefusal === 'object' && typeof e.lastRefusal.reason === 'string'
      ? { lastRefusal: { reason: e.lastRefusal.reason } } : {}),
  };
}

function readAll(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('profession state file is not a JSON object');
  }
  return parsed;
}

function result(ok, entry, reason) {
  const r = { ok, on: entry.on, count: entry.count, lastGoodCount: entry.lastGoodCount, updatedAt: entry.updatedAt };
  if (reason) r.reason = reason;
  return r;
}

function applyChange(profession, validate, apply) {
  if (typeof profession !== 'string' || !profession.trim()) {
    return result(false, defaultEntry(), 'profession must be a non-empty string');
  }
  const file = process.env.AGENT_MANAGER_PROFESSION_STATE_PATH;
  if (!file) return result(false, defaultEntry(), 'AGENT_MANAGER_PROFESSION_STATE_PATH is not set');
  let all;
  try {
    all = readAll(file);
  } catch (e) {
    return result(false, defaultEntry(), `could not read profession state: ${e.message}`);
  }
  const before = entryOf(all, profession);
  const invalid = validate();
  if (invalid) {
    // A refusal is stored on the profession's record as lastRefusal, and the file is written so the reason survives until an accepted setter clears it.
    all[profession] = { ...before, lastRefusal: { reason: invalid } };
    try {
      writeJsonAtomicSync(file, all);
    } catch (e) {
      return result(false, before, `could not write profession state: ${e.message}`);
    }
    return result(false, before, invalid);
  }
  const next = apply(before);
  delete next.lastRefusal;
  all[profession] = next;
  try {
    writeJsonAtomicSync(file, all);
  } catch (e) {
    return result(false, before, `could not write profession state: ${e.message}`);
  }
  return result(true, next);
}

function setProfessionSwitch(profession, on) {
  return applyChange(
    profession,
    () => (typeof on === 'boolean' ? null : 'on must be a boolean'),
    (before) => ({ ...before, on, updatedAt: Date.now() })
  );
}

function setProfessionCount(profession, count) {
  return applyChange(
    profession,
    () => (Number.isInteger(count) && count >= 0 ? null : 'count must be a whole number >= 0'),
    (before) => ({ ...before, count, lastGoodCount: count, updatedAt: Date.now() })
  );
}

// True only when the lane is switched off, its heartbeat file exists, and the heartbeat
// was touched after the switch was last changed. Any stat failure counts as no heartbeat.
function laneStillOn(state, heartbeatPath, fsImpl = fs) {
  if (!state || state.on !== false) return false;
  let mtimeMs;
  try {
    mtimeMs = fsImpl.statSync(heartbeatPath).mtimeMs;
  } catch {
    return false;
  }
  const updated = typeof state.updatedAt === 'number' ? state.updatedAt : Date.parse(state.updatedAt);
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(updated)) return false;
  return mtimeMs > updated;
}

// The record map stored at AGENT_MANAGER_PROFESSION_STATE_PATH ({} when the file does not exist yet). Read-only: no write, no timer.
function readProfessionState() {
  const file = process.env.AGENT_MANAGER_PROFESSION_STATE_PATH;
  if (!file) throw new Error('AGENT_MANAGER_PROFESSION_STATE_PATH is not set');
  return readAll(file);
}

module.exports = { setProfessionSwitch, setProfessionCount, laneStillOn, readProfessionState };
