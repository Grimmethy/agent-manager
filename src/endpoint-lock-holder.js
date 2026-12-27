'use strict';

// The endpoint lock holder record: <lockPath>.holder.json with fields lane, task, since, endpointKey, stale (boolean).
// It names which lane and task currently holds an Ollama endpoint lock, so a lane that keeps failing to acquire
// can see who holds it and whether that holder is still alive. This module has no clock: every function runs only
// when a caller invokes it.

const fs = require('fs');
const { ollamaLockKey } = require('./lib/ollama-lock-key.js');

function holderPath(lockPath) {
  return `${lockPath}.holder.json`;
}

// Writes the record with stale:false. Write errors propagate to the caller so the acquire path can see them.
function writeHolder(lockPath, { lane, task, since, endpointKey } = {}) {
  const record = {
    lane: lane == null ? null : String(lane),
    task: task == null ? null : String(task),
    since: since == null ? new Date().toISOString() : since,
    endpointKey: endpointKey == null ? null : String(endpointKey),
    stale: false,
  };
  fs.writeFileSync(holderPath(lockPath), JSON.stringify(record) + '\n');
  return record;
}

// The parsed record, or null when the file is missing or unparseable.
function readHolder(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(holderPath(lockPath), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

// Marks the record stale and keeps the file. Returns the updated record, or null when there is no record.
function markStale(lockPath) {
  const record = readHolder(lockPath);
  if (!record) return null;
  record.stale = true;
  fs.writeFileSync(holderPath(lockPath), JSON.stringify(record) + '\n');
  return record;
}

// One HTTP request to url. A refused connection marks the holder stale and keeps the record.
// Resolves to { up, refused } where refused is true only for ECONNREFUSED.
async function probeHolderEndpoint(lockPath, url, timeoutMs = 2000) {
  try {
    await fetch(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    return { up: true, refused: false };
  } catch (err) {
    const code = (err && err.cause && err.cause.code) || (err && err.code);
    if (code === 'ECONNREFUSED') {
      markStale(lockPath);
      return { up: false, refused: true };
    }
    return { up: false, refused: false };
  }
}

// 'skip' when a live (not stale) holder on another lane has the endpoint and the endpoint is up; 'claim' otherwise.
function claimDecision(holder, lane, task, endpointUp) {
  if (!holder || holder.stale || !endpointUp) return 'claim';
  if (holder.lane === lane) return 'claim';
  return 'skip';
}

// AGENT_MANAGER_LOCK_FAIL_MOVE_AFTER = N. Unset or not a positive whole number returns null.
// Once failCount reaches N, returns the first lane whose endpoint key differs from the current lane's key, or null.
function moveAfterN(failCount, lanes, currentLane, env = process.env) {
  const raw = env && env.AGENT_MANAGER_LOCK_FAIL_MOVE_AFTER;
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  if (!(failCount >= n)) return null;
  const currentKey = ollamaLockKey(currentLane && currentLane.env && currentLane.env.OLLAMA_URL);
  for (const lane of Array.isArray(lanes) ? lanes : []) {
    if (!lane || !lane.env || !lane.env.OLLAMA_URL) continue;
    if (ollamaLockKey(lane.env.OLLAMA_URL) !== currentKey) return lane;
  }
  return null;
}

module.exports = { holderPath, writeHolder, readHolder, markStale, probeHolderEndpoint, claimDecision, moveAfterN };
