'use strict';

/**
 * stuck-copies.js
 *
 * After a merge into a repo, look at that repo's running copy (checkDrift from
 * live-checkout-drift.js) and keep one record per repo in the state folder:
 *   - ahead > 0 AND behind > 0  -> a stuck record: ahead, behind, since, unpushed short ids
 *   - checkDrift cannot read it -> an unknown record (goes to the developer)
 *   - level, only ahead, only behind, or no remote -> no record (any old record is removed)
 *
 * Read-only with respect to git: it runs `remote`, `symbolic-ref`, `rev-list` and `log`
 * only. It never fetches, merges, resets, stashes, pushes or checks out.
 *
 * State file: <stateDir>/stuck-copies.json, shape {version:1, entries:{<repo>: record}}.
 * Written atomically via src/atomic-write.js.
 *
 * CLI:  node src/stuck-copies.js record <repoName> <repoDir> <stateDir>
 *       (called by the dashboard after a successful merge; prints nothing on success)
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('node:child_process');
const { checkDrift } = require('./live-checkout-drift.js');
const { writeJsonAtomicSync } = require('./atomic-write.js');

const STATE_FILE_NAME = 'stuck-copies.json';
const STATE_VERSION = 1;
const GIT_TIMEOUT_MS = 5000;

function statePath(stateDir) {
  return path.join(stateDir, STATE_FILE_NAME);
}

function loadEntries(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && parsed.version === STATE_VERSION && parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
      return parsed.entries;
    }
  } catch (_) {
    // Missing file: start empty. A corrupt file is also treated as empty and rewritten on the next merge.
  }
  return {};
}

function saveEntries(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomicSync(file, { version: STATE_VERSION, entries });
}

function defaultExecGit(repoDir) {
  return (args) => execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// Short ids of commits on HEAD that origin/<branch> does not have.
function unpushedShortIds(execGit, branch) {
  const out = String(execGit(['log', '--format=%h', `refs/remotes/origin/${branch}..HEAD`])).trim();
  return out ? out.split('\n').map((s) => s.trim()).filter(Boolean) : [];
}

function hasRemote(execGit) {
  return String(execGit(['remote'])).trim() !== '';
}

/**
 * Record the state of one repo's running copy after a merge.
 * Returns the record written, or null when no record is kept for this repo.
 */
function recordAfterMerge(repoName, repoDir, { stateDir, execGit: execGitOverride, now = () => new Date().toISOString() } = {}) {
  if (!stateDir) throw new Error('recordAfterMerge: stateDir is required');
  const file = statePath(stateDir);
  const entries = loadEntries(file);
  const prev = entries[repoName];
  const execGit = execGitOverride || defaultExecGit(repoDir);

  let next = null;
  let remote;
  try {
    remote = hasRemote(execGit);
  } catch (err) {
    remote = true; // cannot tell: fall through to checkDrift, which reports the error as unknown
  }

  if (remote) {
    const drift = checkDrift(repoDir, { execGit });
    if (drift.state === 'error') {
      next = {
        repo: repoName,
        state: 'unknown',
        branch: drift.branch,
        error: drift.error,
        since: now(),
      };
    } else if (drift.ahead > 0 && drift.behind > 0) {
      next = {
        repo: repoName,
        state: 'stuck',
        branch: drift.branch,
        ahead: drift.ahead,
        behind: drift.behind,
        since: prev && prev.state === 'stuck' && prev.since ? prev.since : now(),
        unpushedShortIds: unpushedShortIds(execGit, drift.branch),
      };
    }
  }

  if (next) entries[repoName] = next;
  else delete entries[repoName];
  saveEntries(file, entries);
  return next;
}

/** All records in the state file, sorted by repo name. */
function listStuckCopies(stateDir) {
  const entries = loadEntries(statePath(stateDir));
  return Object.keys(entries).sort().map((k) => entries[k]);
}

function main(argv = process.argv.slice(2)) {
  const [cmd, repoName, repoDir, stateDir] = argv;
  if (cmd !== 'record' || !repoName || !repoDir || !stateDir) {
    process.stderr.write('usage: node src/stuck-copies.js record <repoName> <repoDir> <stateDir>\n');
    process.exitCode = 2;
    return;
  }
  recordAfterMerge(repoName, repoDir, { stateDir });
}

module.exports = { recordAfterMerge, listStuckCopies, statePath, STATE_FILE_NAME, STATE_VERSION };

if (require.main === module) {
  main();
}
