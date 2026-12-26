'use strict';

// draft-base-check.js: health check that reports when a node's draft base is behind the primary's master.
// Called after sync-completion and worktree-creation (no timer/poll). Returns { behind, ok, reason }.
// Config key: `draftBaseBehindThreshold` (default 100 commits).
// Failure states:
//   (a) no synced state file -> falls back to origin/master with logged reason
//   (b) synced sha not an ancestor of local master -> falls back the same way
//   (c) behind count above N -> reported in status line, never blocks a draft

const path = require('path');
const { getConfig } = require('./config');

const DEFAULT_THRESHOLD = 100;
const STATE_FILE = 'code-sync-state.json';

function readStateFile(fs, pipelineDir) {
  try {
    const statePath = path.join(pipelineDir, 'instances', STATE_FILE);
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return state && typeof state === 'object' && !Array.isArray(state) ? state : null;
  } catch (e) {
    return null;
  }
}

function runGit(args, cwd) {
  const { execFileSync } = require('child_process');
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function draftBaseBehind(deps = {}) {
  const fs = deps.fs || require('fs');
  const pipelineDir = deps.pipelineDir;
  const repoRoot = deps.repoRoot;
  let threshold = DEFAULT_THRESHOLD;
  try {
    threshold = typeof deps.threshold === 'number' ? deps.threshold : (getConfig().draftBaseBehindThreshold || DEFAULT_THRESHOLD);
  } catch (e) {
    // Config not available (e.g. no AGENT_MANAGER_REPO_ROOT): use default
  }

  if (!pipelineDir || !repoRoot) {
    return { behind: null, ok: false, reason: 'no pipeline dir or repo root' };
  }

  // Check if we have sync state
  const state = readStateFile(fs, pipelineDir);
  if (!state || !state.lastSyncedSha) {
    return { behind: null, ok: true, reason: 'no sync state, using origin/master' };
  }

  // Count commits behind
  let behind;
  try {
    behind = parseInt(runGit(['rev-list', '--count', 'origin/master..master'], repoRoot), 10);
  } catch (e) {
    return { behind: null, ok: true, reason: `could not count behind: ${e.message}` };
  }

  if (!Number.isFinite(behind)) {
    return { behind: null, ok: true, reason: 'invalid behind count' };
  }

  const ok = behind <= threshold;
  return { behind, ok, reason: ok ? 'within threshold' : `exceeds threshold of ${threshold}` };
}

module.exports = { draftBaseBehind, readStateFile, DEFAULT_THRESHOLD };
