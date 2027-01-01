'use strict';

// checkout-lock-repair.js -- repair helpers for a stale .git/index.lock left behind by a git update that was cut off.
// Nothing here deletes a file: a stale lock is renamed to index.lock.stale-<timestamp> so a person can still read it.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const LOCK_NAME = 'index.lock';

function lockPathFor(repoDir) {
  return path.join(repoDir, '.git', LOCK_NAME);
}

// true: some /proc/<pid>/fd link points at the lock. false: /proc was readable and none does. null: /proc cannot be read.
function heldInProc(lockPath, procRoot) {
  let pids;
  try { pids = fs.readdirSync(procRoot); } catch { return null; }
  let target = lockPath;
  try { target = path.join(fs.realpathSync(path.dirname(lockPath)), path.basename(lockPath)); } catch { /* keep as given */ }
  for (const pid of pids) {
    if (!/^[0-9]+$/.test(pid)) continue;
    let fds;
    try { fds = fs.readdirSync(path.join(procRoot, pid, 'fd')); } catch { continue; } // another user's process: not visible to us
    for (const fd of fds) {
      try { if (fs.readlinkSync(path.join(procRoot, pid, 'fd', fd)) === target) return true; } catch { /* the fd closed meanwhile */ }
    }
  }
  return false;
}

// fuser fallback when /proc cannot be read: exit 0 = held, exit 1 = nobody holds it, anything else = unknown.
function heldByFuser(lockPath) {
  try {
    execFileSync('fuser', [lockPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch (e) {
    return e && e.status === 1 ? false : null;
  }
}

function holder(lockPath, procRoot) {
  const inProc = heldInProc(lockPath, procRoot);
  return inProc !== null ? inProc : heldByFuser(lockPath);
}

// Returns the .git/index.lock path only when it is older than minAgeMs and nothing holds it.
// Otherwise null: no lock, too young, held, or the holder cannot be determined.
function findStaleLock(repoDir, { minAgeMs, procRoot = '/proc' } = {}) {
  if (!Number.isFinite(minAgeMs) || minAgeMs < 0) throw new TypeError('findStaleLock: minAgeMs must be a non-negative number');
  const lockPath = lockPathFor(repoDir);
  let st;
  try { st = fs.statSync(lockPath); } catch { return null; }
  if (Date.now() - st.mtimeMs < minAgeMs) return null;
  return holder(lockPath, procRoot) === false ? lockPath : null;
}

// Renames the lock to index.lock.stale-<timestamp> in the same folder. Never deletes; refuses to overwrite an existing archive.
function archiveStaleLock(lockPath) {
  const target = path.join(path.dirname(lockPath), `${LOCK_NAME}.stale-${Date.now()}`);
  if (fs.existsSync(target)) throw new Error(`archiveStaleLock: ${target} already exists; not overwriting`);
  fs.renameSync(lockPath, target);
  return target;
}

function git(repoDir, args) {
  try {
    return { code: 0, out: execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    return { code: typeof e.status === 'number' ? e.status : 2, out: String(e.stdout || '') };
  }
}

function gitPaths(repoDir, args) {
  const r = git(repoDir, args);
  return r.code === 0 ? r.out.split('\n').map((l) => l.trim()).filter(Boolean) : null;
}

// True when the staged paths are exactly the paths origin/<branch> changes over HEAD, and HEAD is an ancestor of origin/<branch>:
// the signature of a git update that wrote the index but was cut off before it moved HEAD.
function detectHalfApplied(repoDir, branch) {
  const ref = `origin/${branch}`;
  if (git(repoDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/${ref}`]).code !== 0) return false;
  if (git(repoDir, ['merge-base', '--is-ancestor', 'HEAD', ref]).code !== 0) return false;
  const staged = gitPaths(repoDir, ['diff', '--cached', '--name-only']) || [];
  const changed = gitPaths(repoDir, ['diff', '--name-only', 'HEAD', ref]);
  if (staged.length === 0 || changed === null) return false;
  const want = new Set(changed);
  return new Set(staged).size === want.size && staged.every((p) => want.has(p));
}

module.exports = { findStaleLock, archiveStaleLock, detectHalfApplied };
