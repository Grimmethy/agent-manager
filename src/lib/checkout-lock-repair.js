'use strict';

// checkout-lock-repair.js -- helpers to repair a stale .git/index.lock left by a git update that was cut off.
// Nothing here deletes a file: a stale lock is renamed to index.lock.stale-<timestamp> so a person can still read it.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const LOCK_NAME = 'index.lock';

function lockPathFor(repoDir) {
  return path.join(repoDir, '.git', LOCK_NAME);
}

// true: an fd under procRoot/<pid>/fd resolves to lockReal. false: procRoot is readable and none does. null: procRoot cannot be read.
function heldInProc(lockReal, procRoot) {
  let pids;
  try { pids = fs.readdirSync(procRoot); } catch { return null; }
  for (const pid of pids) {
    if (!/^[0-9]+$/.test(pid)) continue;
    let fds;
    try { fds = fs.readdirSync(path.join(procRoot, pid, 'fd')); } catch { continue; } // another user's process: not visible to us
    for (const fd of fds) {
      try { if (fs.readlinkSync(path.join(procRoot, pid, 'fd', fd)) === lockReal) return true; } catch { /* fd closed meanwhile */ }
    }
  }
  return false;
}

// fuser fallback: exit 0 = held, exit 1 = nobody holds it. Anything else (including fuser missing) = null, unknown.
function heldByFuser(lockPath) {
  try {
    execFileSync('fuser', [lockPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch (e) {
    if (e && e.status === 1) return false;
    return null;
  }
}

// Returns the .git/index.lock path only when it is older than minAgeMs and no process holds it. Otherwise null.
// onDismiss(reason) is called with 'too-young', 'held' or 'holder-unknown' when a lock exists but is left alone.
function findStaleLock(repoDir, { minAgeMs, procRoot = '/proc', onDismiss = () => {} } = {}) {
  if (!Number.isFinite(minAgeMs) || minAgeMs < 0) throw new TypeError('findStaleLock: minAgeMs must be a non-negative number');
  const lockPath = lockPathFor(repoDir);
  let st;
  try { st = fs.statSync(lockPath); } catch { return null; }
  if (Date.now() - st.mtimeMs < minAgeMs) { onDismiss('too-young'); return null; }
  let lockReal;
  try { lockReal = path.join(fs.realpathSync(path.dirname(lockPath)), LOCK_NAME); } catch { onDismiss('holder-unknown'); return null; }
  let verdict = heldInProc(lockReal, procRoot);
  if (verdict === null) verdict = heldByFuser(lockPath);
  if (verdict === true) { onDismiss('held'); return null; }
  if (verdict === null) { onDismiss('holder-unknown'); return null; }
  return lockPath;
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

function gitLines(repoDir, args) {
  const r = git(repoDir, args);
  return r.code === 0 ? r.out.split('\n').map((l) => l.trim()).filter(Boolean) : null;
}

// True when HEAD is an ancestor of origin/<branch> and the staged paths are exactly the paths origin/<branch> changes over HEAD:
// the signature of a git update that wrote the index but was cut off before it moved HEAD.
function detectHalfApplied(repoDir, branch) {
  const ref = `origin/${branch}`;
  if (git(repoDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/${ref}`]).code !== 0) return false;
  if (git(repoDir, ['merge-base', '--is-ancestor', 'HEAD', ref]).code !== 0) return false;
  const staged = gitLines(repoDir, ['diff', '--cached', '--name-only']);
  const changed = gitLines(repoDir, ['diff', '--name-only', 'HEAD', ref]);
  if (!staged || !changed || staged.length === 0) return false;
  const want = new Set(changed);
  const got = new Set(staged);
  return got.size === want.size && [...got].every((p) => want.has(p));
}

module.exports = { findStaleLock, archiveStaleLock, detectHalfApplied };
