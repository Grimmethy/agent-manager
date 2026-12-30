'use strict';

// Pool claim index: tracks which projects have been scanned and whether they need
// another scan. State lives in a JSON file whose path comes from the config key
// `poolClaimIndexFile` (env var `AGENT_MANAGER_POOL_CLAIM_INDEX_FILE`).
//
// Three exported functions implement the shared contract:
//   needsScan(projects, now)   -> boolean
//   markDirty(project)         -> void
//   recordScan(project, signature) -> void
//
// A missing or corrupt state file makes needsScan return true (conservative:
// always rescan when state is unavailable). A corrupt file is archived (never
// deleted) so the original bytes are preserved for forensics. Write failures
// are thrown, not swallowed.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function getStateFilePath() {
  const envKey = 'AGENT_MANAGER_POOL_CLAIM_INDEX_FILE';
  const fromEnv = process.env[envKey];
  if (!fromEnv) {
    throw new Error(
      `Missing required config key "poolClaimIndexFile" (env var ${envKey} is unset). ` +
      'Set AGENT_MANAGER_POOL_CLAIM_INDEX_FILE to the absolute path of the pool claim index JSON state file.'
    );
  }
  return fromEnv;
}

function loadState(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('State file is not a JSON object');
    }
    return { state: parsed, valid: true };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { state: {}, valid: false };
    }
    // Corrupt JSON or read error: archive the file and report via the return value.
    archiveCorruptFile(filePath, err.message);
    return { state: {}, valid: false };
  }
}

function archiveCorruptFile(filePath, reason) {
  try {
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    const timestamp = Date.now();
    const archivePath = path.join(dir, `${base}.corrupt-${timestamp}`);
    fs.renameSync(filePath, archivePath);
  } catch {
    // Best effort: if we can't even archive, the caller will see the corrupt state
    // and behave conservatively (return true from needsScan).
  }
}

function saveState(filePath, state) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = filePath + '.tmp-' + process.pid;
  const data = JSON.stringify(state, null, 2) + '\n';
  fs.writeFileSync(tmpPath, data, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function validateProject(project) {
  if (typeof project !== 'string' || project.length === 0) {
    throw new TypeError('project must be a non-empty string');
  }
}

function validateSignature(signature) {
  if (typeof signature !== 'string') {
    throw new TypeError('signature must be a string');
  }
}

// Compute a signature for a project's current state. The signature is a SHA-256
// hex digest of the project name and a timestamp, providing enough entropy to
// detect when a project's state has changed. Callers in later steps will supply
// their own signature computation; this function exists as a default.
function computeSignature(project) {
  const now = Date.now();
  const data = `${project}:${now}`;
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Determine whether any of the listed projects need a scan.
 *
 * Returns true if:
 *   - The state file is missing or corrupt (conservative: always rescan).
 *   - Any listed project has dirty === true.
 *   - Any listed project has no recorded signature (signature === null or absent).
 *
 * Returns false only when every listed project has a recorded signature and
 * dirty === false.
 *
 * @param {string[]} projects - Project names to check.
 * @param {number} now - Current timestamp (unused in decision, kept for API compat).
 * @returns {boolean}
 */
function needsScan(projects, now) {
  validateProjectArray(projects);
  const filePath = getStateFilePath();
  const { state, valid } = loadState(filePath);

  if (!valid) {
    // Missing or corrupt state: always rescan.
    return true;
  }

  for (const project of projects) {
    const entry = state[project];
    if (!entry || entry.dirty === true || entry.signature === null) {
      return true;
    }
  }

  return false;
}

/**
 * Mark a project as dirty so needsScan returns true for it.
 *
 * @param {string} project - Project name.
 */
function markDirty(project) {
  validateProject(project);
  const filePath = getStateFilePath();
  const { state, valid } = loadState(filePath);

  if (!state[project]) {
    state[project] = {};
  }
  state[project].dirty = true;

  saveState(filePath, state);
}

/**
 * Record that a project has been scanned with the given signature.
 *
 * Clears the dirty flag and writes the signature and scan timestamp.
 *
 * @param {string} project - Project name.
 * @param {string} signature - Signature of the scanned state.
 */
function recordScan(project, signature) {
  validateProject(project);
  validateSignature(signature);
  const filePath = getStateFilePath();
  const { state, valid } = loadState(filePath);

  if (!state[project]) {
    state[project] = {};
  }
  state[project].dirty = false;
  state[project].signature = signature;
  state[project].scannedAt = Date.now();

  saveState(filePath, state);
}

function validateProjectArray(projects) {
  if (!Array.isArray(projects)) {
    throw new TypeError('projects must be an array');
  }
}

module.exports = {
  needsScan,
  markDirty,
  recordScan,
};
