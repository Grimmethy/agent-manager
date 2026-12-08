'use strict';

// Records GitHub reachability state from failed git network calls.
// NETWORK_KINDS mirrors the set in src/pipeline-executor.js (duplicated here; flag for later cleanup).
// No timers or polling: every function runs only when a caller invokes it.

const fs = require('fs');
const path = require('path');
const { classifyGitError } = require('./git-error-classifier');
const { writeJsonAtomicSync } = require('./atomic-write.js');

const GITHUB_REACHABILITY_STATE_PATH = 'state/github-reachability.json';
const NETWORK_KINDS = new Set(['network-dns', 'network-unreachable']);
const REPO_ROOT = path.join(__dirname, '..');

function stateFile() {
  return path.join(REPO_ROOT, GITHUB_REACHABILITY_STATE_PATH);
}

function recordGitNetworkFailure({ stderr, exitCode, now } = {}) {
  const { kind, message } = classifyGitError(stderr, exitCode);
  if (!NETWORK_KINDS.has(kind)) return null;
  const record = { kind, message, failedAt: (now || new Date()).toISOString() };
  writeJsonAtomicSync(stateFile(), record);
  return record;
}

function clearGitReachabilityState() {
  try {
    fs.unlinkSync(stateFile());
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

function readGitReachabilityState() {
  let text;
  try {
    text = fs.readFileSync(stateFile(), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return JSON.parse(text);
}

module.exports = {
  GITHUB_REACHABILITY_STATE_PATH,
  recordGitNetworkFailure,
  clearGitReachabilityState,
  readGitReachabilityState,
};
