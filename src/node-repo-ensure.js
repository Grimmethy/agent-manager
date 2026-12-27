'use strict';

// Repo on demand (multi-node plan, FF-3 piece 3f): makes sure a task's repository is checked out on this node.
//   ensureRepo({name, remoteUrl, baseBranch}, {reposDir, git, env, validate, now, sleep}) -> {ok, path, head, updated, reason?}
// reposDir/<name> is cloned from remoteUrl when it is missing, otherwise `git fetch origin` runs there. The checked-out base branch is then
// fast-forwarded to origin/<baseBranch> ONLY when it is the branch checked out, the tree has no tracked changes and the update is a fast-forward;
// a dirty, diverged or other-branch checkout is left alone and reported as {ok:true, updated:false, reason}. Nothing here deletes, resets or force-moves anything.
// A missing repo is cloned into reposDir/<name>.cloning and renamed into place only when git succeeds, so a stopped clone never leaves a half repo under the final name.
// A per-repo lock folder reposDir/<name>.lock makes a second caller wait for or reuse the first clone. A first clone has no GIT_TIMEOUT_MS: git's own
// http.lowSpeedLimit / http.lowSpeedTime end a dead transfer. Fetch and the other commands keep GIT_TIMEOUT_MS.
// Safety: the name may only hold letters, digits, dots, dashes and underscores (and is not . or ..); the url must be https://github.com/<owner>/<name>(.git)
// (tests inject a different `validate`). git is an injected function (args, cwd, timeoutMs) -> {ok, out}; the default runs the real git, with GIT_TIMEOUT_MS
// unless timeoutMs is null (no limit). Settings: AGENT_MANAGER_NODE_REPOS_DIR (default /workspace/GitHub). now (clock) and sleep are injectable for tests.
// No network except what git itself does.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DEFAULT_REPOS_DIR = '/workspace/GitHub';
const GIT_TIMEOUT_MS = 120000;
// A first clone has no GIT_TIMEOUT_MS: git stops it only when throughput stays under CLONE_LOW_SPEED_LIMIT bytes/s for CLONE_LOW_SPEED_TIME_S seconds.
const CLONE_LOW_SPEED_LIMIT = 1000;
const CLONE_LOW_SPEED_TIME_S = 60;
// A second caller for the same missing repo waits up to LOCK_ATTEMPTS x LOCK_WAIT_MS for the first clone, then gives up.
const LOCK_ATTEMPTS = 900;
const LOCK_WAIT_MS = 1000;
const NAME_RE = /^[A-Za-z0-9._-]+$/;
const URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?(\.git)?$/;

function defaultGit(args, cwd, timeoutMs = GIT_TIMEOUT_MS) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: timeoutMs || undefined });
  if (r.error || r.status !== 0) return { ok: false, out: String(r.stderr || (r.error && r.error.message) || '').trim() };
  return { ok: true, out: String(r.stdout || '').trim() };
}

function defaultValidate(remoteUrl) {
  return typeof remoteUrl === 'string' && URL_RE.test(remoteUrl);
}

function validName(name) {
  return typeof name === 'string' && NAME_RE.test(name) && name !== '.' && name !== '..';
}

function defaultSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isCheckout(repoPath) {
  return fs.existsSync(path.join(repoPath, '.git'));
}

function headOf(git, repoPath) {
  const head = git(['rev-parse', 'HEAD'], repoPath);
  return head.ok ? head.out : '';
}

// The lock holder is dead when the pid it recorded no longer exists.
function holderIsDead(lockDir) {
  let pid;
  try { pid = Number(fs.readFileSync(path.join(lockDir, 'pid'), 'utf8')); } catch (e) { return false; }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
}

// Takes the lock folder; a stale one (dead holder) is removed and taken once more. -> true when this caller holds it.
function takeLock(lockDir) {
  for (let i = 0; i < 2; i++) {
    try {
      fs.mkdirSync(lockDir);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (!holderIsDead(lockDir)) return false;
      fs.rmSync(lockDir, { recursive: true, force: true });
      continue;
    }
    fs.writeFileSync(path.join(lockDir, 'pid'), String(process.pid));
    return true;
  }
  return false;
}

// One clone into <name>.cloning, renamed to the final path only when git succeeded. The caller holds the lock.
function cloneInto(git, { name, remoteUrl, root, repoPath, now }) {
  const tmpPath = path.join(root, `${name}.cloning`);
  fs.rmSync(tmpPath, { recursive: true, force: true });
  const started = now();
  const cloned = git(['clone', '-c', `http.lowSpeedLimit=${CLONE_LOW_SPEED_LIMIT}`, '-c', `http.lowSpeedTime=${CLONE_LOW_SPEED_TIME_S}`, '--', remoteUrl, tmpPath], root, null);
  const secs = Math.round((now() - started) / 1000);
  const fail = (detail) => {
    fs.rmSync(tmpPath, { recursive: true, force: true });
    return { ok: false, reason: `clone failed: ${name} after ${secs}s: ${detail}` };
  };
  if (!cloned.ok) return fail(cloned.out || 'git gave no error text');
  try { fs.renameSync(tmpPath, repoPath); } catch (e) { return fail(`cannot move the clone into place (${e.message})`); }
  return { ok: true };
}

// Clones a missing repo once for all callers. -> ensureRepo result
function cloneMissing({ name, remoteUrl, root, repoPath }, { git, now, sleep }) {
  const lockDir = path.join(root, `${name}.lock`);
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    if (isCheckout(repoPath)) return { ok: true, path: repoPath, head: headOf(git, repoPath), updated: false, reason: 'cloned by another caller' };
    let locked;
    try { locked = takeLock(lockDir); } catch (e) { return { ok: false, path: repoPath, reason: `clone failed: ${name}: cannot take the clone lock (${e.message})` }; }
    if (locked) {
      try {
        if (isCheckout(repoPath)) return { ok: true, path: repoPath, head: headOf(git, repoPath), updated: false, reason: 'cloned by another caller' };
        const cloned = cloneInto(git, { name, remoteUrl, root, repoPath, now });
        if (!cloned.ok) return { ok: false, path: repoPath, reason: cloned.reason };
        return { ok: true, path: repoPath, head: headOf(git, repoPath), updated: true, reason: 'cloned' };
      } finally {
        fs.rmSync(lockDir, { recursive: true, force: true });
      }
    }
    sleep(LOCK_WAIT_MS);
  }
  return { ok: false, path: repoPath, reason: `clone failed: ${name}: another clone of this repo is still running` };
}

// The base branch to follow: the one asked for, else origin/HEAD's, else main.
function resolveBase(git, repoPath, baseBranch) {
  if (typeof baseBranch === 'string' && baseBranch.trim()) return baseBranch.trim();
  const head = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repoPath);
  return head.ok && head.out ? head.out.replace(/^origin\//, '') : 'main';
}

// Fast-forwards the checked-out base branch when that is safe. -> { updated, reason? }
function fastForward(git, repoPath, base) {
  const current = git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath);
  if (!current.ok || current.out !== base) return { updated: false, reason: `checked out branch is not ${base}` };
  const dirty = git(['status', '--porcelain', '--untracked-files=no'], repoPath);
  if (!dirty.ok) return { updated: false, reason: 'cannot read the working tree status' };
  if (dirty.out) return { updated: false, reason: 'tracked changes in the working tree' };
  const remote = git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`], repoPath);
  if (!remote.ok || !remote.out) return { updated: false, reason: `origin/${base} does not exist` };
  const local = git(['rev-parse', 'HEAD'], repoPath);
  if (local.ok && local.out === remote.out) return { updated: false, reason: 'already up to date' };
  const ancestor = git(['merge-base', '--is-ancestor', 'HEAD', `origin/${base}`], repoPath);
  if (!ancestor.ok) return { updated: false, reason: `local ${base} has diverged from origin/${base}` };
  const merged = git(['merge', '--ff-only', `origin/${base}`], repoPath);
  return merged.ok ? { updated: true } : { updated: false, reason: 'fast-forward failed' };
}

function ensureRepo(spec, { reposDir, git = defaultGit, env = process.env, validate = defaultValidate, now = Date.now, sleep = defaultSleep } = {}) {
  const { name, remoteUrl, baseBranch } = spec || {};
  if (!validName(name)) return { ok: false, reason: 'invalid repo name' };
  if (!validate(remoteUrl)) return { ok: false, reason: 'invalid remote url' };
  const root = path.resolve(reposDir || env.AGENT_MANAGER_NODE_REPOS_DIR || DEFAULT_REPOS_DIR);
  const repoPath = path.join(root, name);

  if (!isCheckout(repoPath)) {
    try { fs.mkdirSync(root, { recursive: true }); } catch (e) { return { ok: false, reason: 'cannot create the repos directory' }; }
    return cloneMissing({ name, remoteUrl, root, repoPath }, { git, now, sleep });
  }

  const fetched = git(['fetch', 'origin'], repoPath, GIT_TIMEOUT_MS);
  if (!fetched.ok) return { ok: false, path: repoPath, reason: 'fetch failed' };
  const base = resolveBase(git, repoPath, baseBranch);
  const result = fastForward(git, repoPath, base);
  const head = git(['rev-parse', 'HEAD'], repoPath);
  const out = { ok: true, path: repoPath, head: head.ok ? head.out : '', updated: result.updated };
  if (result.reason) out.reason = result.reason;
  return out;
}

module.exports = { ensureRepo, defaultGit, defaultValidate, validName, DEFAULT_REPOS_DIR, GIT_TIMEOUT_MS };
