'use strict';

// One-shot lane entries: one JSON file per entry in a folder, read on demand.
//
// Folder: AGENT_MANAGER_ONE_SHOT_DIR, else <home>/.local/state/agent-manager/one-shot-lanes.
// A missing folder is an empty list. Only top-level *.json files are read, sorted by name.
//
// Each file yields at most one entry, shaped like a cloud lane (see the header of src/lanes.js):
//   provider 'cloud', cloud true, preempt 'never', id worker-once<n>.
// Partial entries are FILLED IN, not rejected, for the optional fields: taskClasses absent or null
// means any task source; contextTokens absent means the model's default (lanes.js cloudDefaultContextTokens). Fields that are present must be valid,
// otherwise the file is skipped.
//
// Failures never throw. Each bad file goes to `skipped` as { file, reason } for the caller to report.
// There is no limit on how many entries are returned: each escalation and each critical item gets its own lane (owner 2026-12-19).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { switchDir } = require('./worker-switch.js');

const ONE_SHOT_ID_RE = /^worker-once\d+$/;

const DEFAULT_SEGMENTS = ['.local', 'state', 'agent-manager', 'one-shot-lanes'];
const CONTEXT_TOKENS_MIN = 8192;
const CONTEXT_TOKENS_MAX = 1000000;

function oneShotDir(env = process.env) {
  const configured = env && env.AGENT_MANAGER_ONE_SHOT_DIR;
  if (configured && String(configured).trim()) return path.resolve(String(configured));
  return path.join(os.homedir(), ...DEFAULT_SEGMENTS);
}

function idFor(basename, position) {
  const digits = basename.match(/\d+/);
  const n = digits ? digits[0] : String(position);
  return `worker-once${n}`;
}

// Returns { entry } or { reason }.
function toCloudEntry(raw, id) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { reason: 'not-an-object' };
  }
  if (raw.cloud !== undefined && raw.cloud !== true) {
    return { reason: 'cloud-must-be-true' };
  }
  if (raw.preempt !== undefined && raw.preempt !== 'never') {
    return { reason: 'preempt-must-be-never' };
  }
  let taskClasses = null;
  if (raw.taskClasses !== undefined && raw.taskClasses !== null) {
    const ok = Array.isArray(raw.taskClasses)
      && raw.taskClasses.length > 0
      && raw.taskClasses.every((s) => typeof s === 'string' && s.trim() !== '');
    if (!ok) return { reason: 'bad-taskClasses' };
    taskClasses = raw.taskClasses.slice();
  }
  let contextTokens = null;   // absent: lanes.js gives the model's own default (80% of its real window)
  if (raw.contextTokens !== undefined) {
    const c = raw.contextTokens;
    if (!Number.isInteger(c) || c < CONTEXT_TOKENS_MIN || c > CONTEXT_TOKENS_MAX) {
      return { reason: 'bad-contextTokens' };
    }
    contextTokens = c;
  }
  if (raw.reviews !== undefined && typeof raw.reviews !== 'boolean') {
    return { reason: 'bad-reviews' };
  }
  const entry = {
    ...raw,
    id,
    provider: 'cloud',
    cloud: true,
    preempt: 'never',
    taskClasses,
    ...(contextTokens !== null ? { contextTokens } : {}),
  };
  return { entry };
}

function readOneShotEntries(env = process.env) {
  const dir = oneShotDir(env);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { entries: [], skipped: [] };
    return { entries: [], skipped: [{ file: dir, reason: `unreadable: ${err.code || err.message}` }] };
  }

  const files = names.filter((n) => n.endsWith('.json')).sort();
  const entries = [];
  const skipped = [];

  files.forEach((name, index) => {
    const full = path.join(dir, name);
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch (err) {
      skipped.push({ file: name, reason: `malformed-json: ${err.message}` });
      return;
    }
    const id = idFor(path.basename(name, '.json'), index + 1);
    const result = toCloudEntry(raw, id);
    if (result.reason) {
      skipped.push({ file: name, reason: result.reason });
      return;
    }
    entries.push(result.entry);
  });

  return { entries, skipped };
}

// Delete what a finished one-shot lane leaves behind: its entry file, its switch marker and its heartbeat file. A lane that is not a
// one-shot lane is left alone. Missing files are fine.
function removeOneShotLane(laneId, { env = process.env, pipelineDir, instancesDir = env.AGENT_MANAGER_INSTANCES_DIR } = {}) {
  if (!ONE_SHOT_ID_RE.test(String(laneId))) return false;
  const files = [path.join(oneShotDir(env), `${laneId}.json`), path.join(switchDir(env), laneId)];
  if (pipelineDir) files.push(path.join(pipelineDir, 'instances', `${laneId}.json`));
  if (instancesDir) files.push(path.join(instancesDir, `${laneId}.json`));
  for (const f of files) {
    try { fs.unlinkSync(f); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  return true;
}

module.exports = { readOneShotEntries, oneShotDir, removeOneShotLane, ONE_SHOT_ID_RE };
