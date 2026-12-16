'use strict';

// repo-upkeep.js -- keeps every registered project's git repository maintained.
//
// Why (2026-12-14, agent-manager checkout: ~25,000 loose objects, 44 packs, .git/gc.log): with many loose objects but no more than gc.autoPackLimit packs,
// `git gc --auto` only repacks INCREMENTALLY (reachable objects into a new pack) and never moves unreachable ones into a cruft pack. The pipeline's trial merges
// (`git merge-tree --write-tree`) and scratch worktrees leave thousands a day, all younger than gc.pruneExpire, so prune keeps them loose, git finds "too many"
// again, writes .git/gc.log and switches its automatic clean-up off. A plain `git gc` does the full cruft repack: they go into one cruft pack, kept until git's
// normal expiry, and gc.log is removed.
//
// It runs `git gc` and nothing else: git's default expiry (never --prune=now), no worktree folder is removed, no branch, stash or index is touched.
//
// OFF until the owner switches it on: `touch <state dir>/enabled`. `--dry-run` lists what a run would do, switch or no switch.
// State dir: AGENT_MANAGER_REPO_UPKEEP_STATE_DIR, default ~/.local/state/agent-manager/repo-upkeep. Kill switch: AGENT_MANAGER_REPO_UPKEEP=off.
// Called by scripts/queue-watcher.sh each tick (the one clock), detached and single-instance at idle priority.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const GIT_DEFAULT_GC_AUTO = 6700;                       // git's own gc.auto
const GIT_DEFAULT_LOG_EXPIRY_MS = 24 * 60 * 60 * 1000;  // git's own gc.logExpiry: after a failed run, wait as long as git itself would

function stateDir(env = process.env) {
  return String(env.AGENT_MANAGER_REPO_UPKEEP_STATE_DIR || '').trim() || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'repo-upkeep');
}

// git must act on the repository we name, never on one inherited from the caller's environment.
function gitEnv(env) {
  const out = { ...env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_INDEX_FILE', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete out[k];
  return out;
}

function git(repoRoot, args, env) {
  return spawnSync('git', ['-C', repoRoot, ...args], { env: gitEnv(env), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

// The repository's shared .git directory, without starting git (this runs on every tick). null when there is none.
function commonGitDir(repoRoot) {
  try {
    const dot = path.join(repoRoot, '.git');
    if (fs.statSync(dot).isDirectory()) return fs.realpathSync(dot);
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dot, 'utf8'));
    if (!m) return null;
    let dir = path.resolve(repoRoot, m[1].trim());
    try { dir = path.resolve(dir, fs.readFileSync(path.join(dir, 'commondir'), 'utf8').trim()); } catch { /* a separate git dir has no commondir file */ }
    return fs.realpathSync(dir);
  } catch {
    return null;
  }
}

// git's own estimate of the loose object count: the entries of objects/17, one of 256 equal buckets.
function looseSample(commonDir) {
  try { return fs.readdirSync(path.join(commonDir, 'objects', '17')).filter((n) => /^[0-9a-f]{38,}$/.test(n)).length; } catch { return 0; }
}

function gitConfig(repoRoot, args, env) {
  const r = git(repoRoot, ['config', ...args], env);
  return r.status === 0 ? r.stdout.trim() : null;
}

// Does this repository need a run? -> { need, reason }. Cheap: a repo with no gc.log and an empty bucket starts no git process.
function assess(repoRoot, { env = process.env } = {}) {
  const commonDir = commonGitDir(repoRoot);
  if (!commonDir) return { need: false, reason: 'not a git repository', commonDir: null };
  const gcLog = fs.existsSync(path.join(commonDir, 'gc.log'));
  const sample = looseSample(commonDir);
  if (!gcLog && sample === 0) return { need: false, reason: 'clean', commonDir };
  const configured = gitConfig(repoRoot, ['--type=int', '--get', 'gc.auto'], env);
  const auto = configured === null ? GIT_DEFAULT_GC_AUTO : Number(configured);
  if (!(auto > 0)) return { need: false, reason: 'automatic gc is switched off here (gc.auto)', commonDir };
  const tooMany = sample > Math.ceil(auto / 256);
  if (!gcLog && !tooMany) return { need: false, reason: 'clean', commonDir };
  // A run uses the repository's own expiry settings; "now" would drop the grace period, so such a repository is left to its owner.
  for (const key of ['gc.pruneExpire', 'gc.worktreePruneExpire']) {
    if (String(gitConfig(repoRoot, ['--get', key], env) || '').toLowerCase() === 'now') return { need: false, reason: `left alone: ${key}=now`, commonDir };
  }
  const reasons = [];
  if (gcLog) reasons.push('gc.log blocks automatic gc');
  if (tooMany) reasons.push(`about ${sample * 256} loose objects (limit ${auto})`);
  return { need: true, reason: reasons.join('; '), commonDir };
}

function runGc(repoRoot, env) {
  const r = git(repoRoot, ['-c', 'gc.cruftPacks=true', 'gc', '--quiet'], env);
  const output = `${r.stderr || ''}${r.error ? r.error.message : ''}`.trim();
  return { ok: r.status === 0, busy: /gc is already running/.test(output), output };
}

function readState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch {
    return {};
  }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}

// A failed run becomes a side finding, so it reaches the queue instead of only a log. One per episode.
function fileFinding(repoRoot, detail, env) {
  const { writeSideFindingInbox } = require('./side-finding.js');
  writeSideFindingInbox({
    title: `Repository upkeep failed in ${path.basename(repoRoot)}: git gc did not clean it up`,
    body: `src/repo-upkeep.js ran "git gc" in ${repoRoot} and the repository still needs it.\n${detail.slice(0, 2000)}`,
  }, { source: 'repo-upkeep', pipelineDir: env.AGENT_MANAGER_PIPELINE_DIR, repoRoot });
}

// One pass over the repositories. -> [{ repoRoot, outcome, reason }] for those that needed something.
function upkeep({ repoRoots, env = process.env, now = Date.now(), dryRun = false, report = fileFinding, gc = runGc } = {}) {
  const file = path.join(stateDir(env), 'state.json');
  const results = [];
  const seen = new Set();
  for (const repoRoot of repoRoots) {
    try {
      const a = assess(repoRoot, { env });
      if (!a.need || seen.has(a.commonDir)) continue;
      seen.add(a.commonDir);
      const prev = readState(file)[a.commonDir] || {};
      if (dryRun) { results.push({ repoRoot, outcome: 'would-run', reason: a.reason }); continue; }
      if (prev.failedAt && now - prev.failedAt < GIT_DEFAULT_LOG_EXPIRY_MS) continue;
      const r = gc(repoRoot, env);
      if (!r.ok && r.busy) { results.push({ repoRoot, outcome: 'busy', reason: 'another gc is running' }); continue; }
      const after = assess(repoRoot, { env });
      const failed = !r.ok || after.need;
      const state = readState(file);
      if (failed) {
        const detail = r.ok ? `Still needed after the run: ${after.reason}\n${r.output}` : r.output;
        state[a.commonDir] = { failedAt: now, error: detail.slice(0, 2000) };
        if (!prev.failedAt) report(repoRoot, detail, env);
      } else {
        state[a.commonDir] = { ranAt: now, reason: a.reason };
      }
      writeState(file, state);
      results.push({ repoRoot, outcome: failed ? 'failed' : 'cleaned', reason: a.reason });
    } catch (e) {
      results.push({ repoRoot, outcome: 'error', reason: e && e.message ? e.message : String(e) });
    }
  }
  return results;
}

function registeredRepoRoots(env = process.env) {
  const { listProjects } = require('./chat-projects.js');
  const registryPath = String(env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH || env.AGENT_MANAGER_PROJECTS_PATH || '').trim() || undefined;
  const roots = listProjects({ registryPath, activeRepoRoot: '' }).map((p) => p.repoRoot);
  if (env.AGENT_MANAGER_REPO_ROOT) roots.push(env.AGENT_MANAGER_REPO_ROOT);
  return roots;
}

function main(argv = process.argv.slice(2), env = process.env) {
  const dryRun = argv.includes('--dry-run');
  if (String(env.AGENT_MANAGER_REPO_UPKEEP || '').trim().toLowerCase() === 'off') return [];
  if (!dryRun && !fs.existsSync(path.join(stateDir(env), 'enabled'))) return [];
  const results = upkeep({ repoRoots: registeredRepoRoots(env), env, dryRun });
  for (const r of results) process.stdout.write(`${new Date().toISOString()} ${r.outcome} ${r.repoRoot}: ${r.reason}\n`);
  return results;
}

module.exports = { assess, upkeep, commonGitDir, looseSample, stateDir, registeredRepoRoots, main };

if (require.main === module) main();
