'use strict';

// Dispatch-queue data store (FF-1a): entry schema, queue path, and validated read/write.
// This is a library. Nothing here reacts to a clock, a timer or a file watcher.
// The schema is CLOSED: unknown keys are rejected on write, so a misspelt field cannot persist silently.
// readQueue throws on a corrupt or non-array file instead of returning [], because [] would hide damage.
// writeQueue validates every entry before touching disk, so a bad write leaves the file unchanged.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJsonAtomicSync } = require('./atomic-write');

const LANE_TYPES = ['ornith', 'haiku', 'node', 'all'];
const SIZES = ['tiny', 'normal'];
const ENTRY_KEYS = ['id', 'taskId', 'project', 'laneTypes', 'size', 'reason', 'claimedBy', 'claimedAt', 'takenAt', 'claimMode'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Resolved at call time so tests can point AGENT_MANAGER_DISPATCH_QUEUE at a temp file.
function queuePath() {
  return process.env.AGENT_MANAGER_DISPATCH_QUEUE
    || path.join(os.homedir(), '.local', 'state', 'agent-manager', 'dispatch-queue.json');
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function isIsoString(v) {
  return isNonEmptyString(v) && !Number.isNaN(Date.parse(v));
}

// Returns a list of problems. An empty list means the entry is valid.
function validateEntry(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return ['entry must be an object'];
  const problems = [];
  for (const key of Object.keys(entry)) {
    if (!ENTRY_KEYS.includes(key)) problems.push(`unknown key '${key}'`);
  }
  if (typeof entry.id !== 'string' || !UUID_RE.test(entry.id)) problems.push('id must be a uuid');
  for (const key of ['taskId', 'project', 'reason']) {
    if (!isNonEmptyString(entry[key])) problems.push(`${key} must be a non-empty string`);
  }
  if (!Array.isArray(entry.laneTypes) || entry.laneTypes.length === 0) {
    problems.push('laneTypes must be a non-empty array');
  } else if (entry.laneTypes.some((t) => !LANE_TYPES.includes(t))) {
    problems.push(`laneTypes values must be one of ${LANE_TYPES.join(', ')}`);
  }
  if (!SIZES.includes(entry.size)) problems.push(`size must be one of ${SIZES.join(', ')}`);
  if (entry.claimedBy !== undefined && !isNonEmptyString(entry.claimedBy)) {
    problems.push('claimedBy must be a non-empty string when present');
  }
  if (entry.claimMode !== undefined && entry.claimMode !== 'dispatch') problems.push("claimMode must be 'dispatch' when present");
  for (const key of ['claimedAt', 'takenAt']) {
    if (entry[key] !== undefined && !isIsoString(entry[key])) {
      problems.push(`${key} must be an ISO-8601 string when present`);
    }
  }
  return problems;
}

// Missing file reads as an empty queue. Corrupt or non-array content throws.
function readQueue() {
  const file = queuePath();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`dispatch queue ${file} is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(parsed)) throw new Error(`dispatch queue ${file} must hold a JSON array`);
  parsed.forEach((entry, i) => {
    const problems = validateEntry(entry);
    if (problems.length) throw new Error(`dispatch queue ${file} entry ${i} is invalid: ${problems.join('; ')}`);
  });
  return parsed;
}

// Validates everything first, then persists atomically. Any failure leaves the file untouched.
function writeQueue(entries) {
  if (!Array.isArray(entries)) throw new TypeError('writeQueue expects an array of entries');
  const seen = new Set();
  entries.forEach((entry, i) => {
    const problems = validateEntry(entry);
    if (problems.length) throw new Error(`invalid dispatch-queue entry at index ${i}: ${problems.join('; ')}`);
    if (seen.has(entry.id)) throw new Error(`duplicate dispatch-queue entry id ${entry.id}`);
    seen.add(entry.id);
  });
  const file = queuePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomicSync(file, entries);
}

module.exports = { readQueue, writeQueue, validateEntry, queuePath, LANE_TYPES, SIZES };
