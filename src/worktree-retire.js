'use strict';

// worktree-retire.js -- retires FINISHED scratch worktrees of a registered repository (owner rule 2026-12-15, friction row 2744).
//
// Why: hundreds of scratch worktrees (hand carries, verifier runs, dashboard merges) pile up under the work folders; every git prune/gc/fetch reads each one's HEAD and
// index on a spinning disk, and each detached HEAD keeps its objects reachable. Nothing retired them.
//
// A worktree is retired ONLY when ALL of these hold (anything else is left and listed with the reason):
//   - it is not the main checkout, not bare, not locked, and its folder exists;
//   - its HEAD is a STRICT ancestor of the base (merged: its commits are on the base; a worktree sitting exactly on the base tip may be brand new and is left);
//   - its folder is clean: `git status --porcelain` is empty (no uncommitted and no untracked files) and no merge/rebase/cherry-pick/bisect is in progress;
//   - no running process has its working directory inside it (/proc/<pid>/cwd);
//   - it is not on the hold list (owner-held worktrees: names or paths, one per line, in <state dir>/hold.txt or --hold-file).
// Retiring = MOVE the folder into an archive folder next to it (<parent>/retired-worktrees/) with a note file (date, branch, merged sha, why), then `git worktree prune`
// so git forgets the old path. Nothing is deleted: not the folder, not the branch, not a commit. Every retirement is appended to <state dir>/retired.jsonl.
//
// Dry run by default: `node src/worktree-retire.js` lists what WOULD retire and what is left (and why). `--apply` moves folders and only works once the owner has
// switched it on (`touch <state dir>/enabled`). Not called by any loop: switching it on is the owner's step.
// State dir: AGENT_MANAGER_WORKTREE_RETIRE_STATE_DIR, default ~/.local/state/agent-manager/worktree-retire. Kill switch: AGENT_MANAGER_WORKTREE_RETIRE=off.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ARCHIVE_DIR = 'retired-worktrees';

function stateDir(env = process.env) {
  return String(env.AGENT_MANAGER_WORKTREE_RETIRE_STATE_DIR || '').trim() || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'worktree-retire');
}

const { registerDraftWorktree, draftGitCall } = require('./lib/draft-git.js');

function gitEnv(env) {
  const out = { ...env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_INDEX_FILE', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete out[k];
  return out;
}

function git(dir, args, env) {
  return spawnSync('git', ['-C', dir, ...args], { env: gitEnv(env), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

// -> [{ path, head, branch|null, detached, bare, locked, prunable }] with the main checkout first.
function listWorktrees(repoRoot, env = process.env) {
  const r = git(repoRoot, ['worktree', 'list', '--porcelain'], env);
  if (r.status !== 0) return [];
  const out = [];
  for (const block of r.stdout.split(/\n\n+/)) {
    const wt = { path: null, head: null, branch: null, detached: false, bare: false, locked: false, prunable: false };
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) wt.path = line.slice(9);
      else if (line.startsWith('HEAD ')) wt.head = line.slice(5);
      else if (line.startsWith('branch ')) wt.branch = line.slice(7).replace(/^refs\/heads\//, '');
      else if (line === 'detached') wt.detached = true;
      else if (line === 'bare') wt.bare = true;
      else if (line.startsWith('locked')) wt.locked = true;
      else if (line.startsWith('prunable')) wt.prunable = true;
    }
    if (wt.path) out.push(wt);
  }
  return out;
}

// The branch finished work is merged into: origin/HEAD's target, else origin/master, origin/main, master, main.
function baseRef(repoRoot, env = process.env) {
  const sym = git(repoRoot, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], env);
  const candidates = [];
  if (sym.status === 0 && sym.stdout.trim()) candidates.push(sym.stdout.trim().replace(/^refs\/remotes\//, ''));
  candidates.push('origin/master', 'origin/main', 'master', 'main');
  return candidates.find((c) => git(repoRoot, ['rev-parse', '--verify', '--quiet', `${c}^{commit}`], env).status === 0) || null;
}

// The directories that running processes work in (real paths). Injectable for tests.
function processCwds() {
  const cwds = [];
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)); } catch { return cwds; }
  for (const pid of pids) {
    try { cwds.push(fs.readlinkSync(`/proc/${pid}/cwd`)); } catch { /* gone or not ours */ }
  }
  return cwds;
}

function isInside(dir, root) { return dir === root || dir.startsWith(root.endsWith('/') ? root : `${root}/`); }

function realOr(p) { try { return fs.realpathSync(p); } catch { return p; } }

// Names or paths the owner holds back: one per line in the file, '#' starts a comment.
function readHold(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean); } catch { return []; }
}

function isHeld(wtPath, hold) {
  return hold.some((h) => (h.includes('/') ? realOr(h) === realOr(wtPath) : path.basename(wtPath) === h));
}

// Is a merge, rebase, cherry-pick, revert or bisect in progress in this worktree?
function operationInProgress(repoRoot, wtPath, env) {
  const r = git(wtPath, ['rev-parse', '--git-dir'], env);
  if (r.status !== 0) return false;
  const gitDir = path.resolve(wtPath, r.stdout.trim());
  return ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'].some((n) => fs.existsSync(path.join(gitDir, n)));
}

// Decide for every non-main worktree. -> { base, entries: [{ path, branch, head, verdict: 'retire'|'leave', reason }] }
function plan(repoRoot, { env = process.env, hold = [], cwds = processCwds() } = {}) {
  const base = baseRef(repoRoot, env);
  const all = listWorktrees(repoRoot, env);
  const live = cwds.map(realOr);
  const entries = [];
  for (const wt of all.slice(1)) {
    const e = { path: wt.path, branch: wt.branch, head: wt.head, verdict: 'leave', reason: '' };
    entries.push(e);
    if (wt.bare) { e.reason = 'bare'; continue; }
    if (wt.locked) { e.reason = 'locked'; continue; }
    if (isHeld(wt.path, hold)) { e.reason = 'held by the owner (hold list)'; continue; }
    if (!fs.existsSync(wt.path)) { e.reason = 'folder is missing (git prune handles it)'; continue; }
    if (!base) { e.reason = 'no base branch found'; continue; }
    const real = realOr(wt.path);
    if (live.some((c) => isInside(c, real))) { e.reason = 'a running process works in it'; continue; }
    const anc = git(repoRoot, ['merge-base', '--is-ancestor', wt.head, base], env);
    if (anc.status !== 0) { e.reason = `not merged into ${base}`; continue; }
    const tip = git(repoRoot, ['rev-parse', `${base}^{commit}`], env).stdout.trim();
    if (tip === wt.head) { e.reason = `sits on the tip of ${base} (may be brand new)`; continue; }
    if (operationInProgress(repoRoot, wt.path, env)) { e.reason = 'a merge, rebase or similar is in progress'; continue; }
    // A finished worktree was written by a draft: its own config must not choose what this status starts (lib/draft-git.js).
    if (!registerDraftWorktree(repoRoot, wt.path, { finished: true })) { e.reason = 'the repository does not list this folder as its worktree'; continue; }
    let call;
    try { call = draftGitCall(['status', '--porcelain'], wt.path, gitEnv(env)); } catch (err) { e.reason = err.message; continue; }
    const st = spawnSync('git', call.args, { cwd: wt.path, env: call.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (st.status !== 0) { e.reason = 'git status failed there'; continue; }
    if (st.stdout.trim()) { e.reason = 'not clean (uncommitted or untracked files)'; continue; }
    e.verdict = 'retire';
    e.reason = `merged into ${base}, clean, no process in it`;
  }
  return { base, entries };
}

function freeName(dir, name) {
  let candidate = name;
  for (let i = 2; fs.existsSync(path.join(dir, candidate)) || fs.existsSync(path.join(dir, `${candidate}.retired.txt`)); i += 1) candidate = `${name}-${i}`;
  return candidate;
}

// Move one finished worktree into <parent>/retired-worktrees/ with its note. -> { from, to, note }
function archiveOne(entry, { base, now = new Date() } = {}) {
  const parent = path.dirname(entry.path);
  const archive = path.join(parent, ARCHIVE_DIR);
  fs.mkdirSync(archive, { recursive: true });
  const name = freeName(archive, path.basename(entry.path));
  const to = path.join(archive, name);
  const note = `${to}.retired.txt`;
  fs.writeFileSync(note, [
    `retired: ${now.toISOString()}`,
    `from: ${entry.path}`,
    `branch: ${entry.branch || '(detached HEAD)'}`,
    `merged sha: ${entry.head} (an ancestor of ${base})`,
    `why: ${entry.reason}; moved here by src/worktree-retire.js, nothing deleted (the branch and every commit are still in the repository)`,
    '',
  ].join('\n'), { flag: 'wx' });
  fs.renameSync(entry.path, to);
  return { from: entry.path, to, note };
}

// One pass over one repository. dryRun lists only. -> { base, retired: [...], would: [...], left: [...], pruned }
function retire(repoRoot, { env = process.env, hold = [], cwds, dryRun = true, now = new Date(), log = null } = {}) {
  const p = plan(repoRoot, { env, hold, cwds });
  const result = { repoRoot, base: p.base, retired: [], would: [], left: [], pruned: false };
  for (const e of p.entries) {
    if (e.verdict !== 'retire') { result.left.push(e); continue; }
    if (dryRun) { result.would.push(e); continue; }
    try {
      const moved = archiveOne(e, { base: p.base, now });
      const rec = { at: now.toISOString(), repoRoot, branch: e.branch, head: e.head, ...moved };
      result.retired.push(rec);
      if (log) log(rec);
    } catch (err) {
      result.left.push({ ...e, verdict: 'leave', reason: `move failed: ${err && err.message ? err.message : err}` });
    }
  }
  if (result.retired.length) {
    // git forgets the old paths. Only entries whose folder is gone are touched; nothing else is removed.
    result.pruned = git(repoRoot, ['worktree', 'prune'], env).status === 0;
  }
  return result;
}

function appendLog(env) {
  const file = path.join(stateDir(env), 'retired.jsonl');
  return (rec) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
  };
}

function main(argv = process.argv.slice(2), env = process.env, out = (s) => process.stdout.write(s)) {
  if (String(env.AGENT_MANAGER_WORKTREE_RETIRE || '').trim().toLowerCase() === 'off') return [];
  const apply = argv.includes('--apply');
  const i = argv.indexOf('--hold-file');
  const holdFile = i >= 0 ? argv[i + 1] : path.join(stateDir(env), 'hold.txt');
  const hold = readHold(holdFile);
  let dryRun = true;
  if (apply) {
    if (!fs.existsSync(path.join(stateDir(env), 'enabled'))) out(`not switched on (touch ${path.join(stateDir(env), 'enabled')}): dry run only\n`);
    else dryRun = false;
  }
  const roots = argv.filter((a, k) => !a.startsWith('--') && argv[k - 1] !== '--hold-file');
  const repoRoots = roots.length ? roots : require('./repo-upkeep.js').registeredRepoRoots(env);
  const results = [];
  const seen = new Set();
  for (const repoRoot of repoRoots) {
    const common = git(repoRoot, ['rev-parse', '--git-common-dir'], env);
    const key = common.status === 0 ? realOr(path.resolve(repoRoot, common.stdout.trim())) : repoRoot;
    if (seen.has(key)) continue;
    seen.add(key);
    const r = retire(repoRoot, { env, hold, dryRun, log: dryRun ? null : appendLog(env) });
    results.push(r);
    const reasons = {};
    for (const e of r.left) reasons[e.reason.replace(/^not merged into .*/, 'not merged')] = (reasons[e.reason.replace(/^not merged into .*/, 'not merged')] || 0) + 1;
    out(`${new Date().toISOString()} ${repoRoot}: ${dryRun ? 'would retire' : 'retired'} ${dryRun ? r.would.length : r.retired.length}, left ${r.left.length} ${JSON.stringify(reasons)}\n`);
    for (const e of dryRun ? r.would : r.retired) out(`  ${dryRun ? 'would retire' : 'retired'} ${e.path || e.from}${e.branch ? ` (${e.branch})` : ''}\n`);
  }
  return results;
}

module.exports = { listWorktrees, baseRef, plan, retire, archiveOne, readHold, stateDir, processCwds, main, ARCHIVE_DIR };

if (require.main === module) main();
