'use strict';

// Per-project apply working copy (see docs/apply-workdir.md). Default mode 'dedicated' keeps a
// separate clone under the pipeline state dir so apply never touches the checkout a human edits.
// 'in-place' (opt-in via AGENT_MANAGER_APPLY_MODE=in-place) returns repoRoot unchanged and creates nothing. An explicit
// AGENT_MANAGER_APPLY_REPO_ROOT always wins, in either mode.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const MODES = ['in-place', 'dedicated'];

function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function resolveApplyMode(mode, env = process.env) {
  const raw = String(mode ?? (env || {}).AGENT_MANAGER_APPLY_MODE ?? '').trim();
  if (raw === '') return 'dedicated';
  if (!MODES.includes(raw)) throw new Error(`apply mode ${raw} is not one of ${MODES.join(', ')}`);
  return raw;
}

// Pure: no git or filesystem I/O. Returns the directory apply should mutate.
function resolveApplyWorkdir({ repoRoot, pipelineDir, mode, env = process.env } = {}) {
  if (!repoRoot) throw new Error('resolveApplyWorkdir: repoRoot is required');
  if (env.AGENT_MANAGER_APPLY_REPO_ROOT) return env.AGENT_MANAGER_APPLY_REPO_ROOT;
  if (resolveApplyMode(mode, env) === 'in-place') return repoRoot;
  const workdir = env.AGENT_MANAGER_APPLY_WORKDIR || path.join(pipelineDir || repoRoot, 'apply-workdir');
  if (isInside(workdir, repoRoot)) {
    throw new Error(`dedicated apply workdir ${workdir} is inside repoRoot ${repoRoot}; set AGENT_MANAGER_PIPELINE_DIR (or AGENT_MANAGER_APPLY_WORKDIR) outside the repo`);
  }
  return workdir;
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function detectBase(cwd) {
  try {
    return git(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).replace('origin/', '');
  } catch { /* no origin/HEAD recorded */ }
  for (const b of ['main', 'master']) {
    try {
      git(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`]);
      return b;
    } catch { /* try next */ }
  }
  throw new Error(`could not determine origin's base branch in ${cwd}`);
}

// Creates the dedicated clone on first use, then fetches and hard-resets it to origin/<base>.
// Only ever runs git inside `workdir`; the owner checkout is read once (remote get-url) and never written.
function prepareApplyWorkdir({ repoRoot, workdir, base } = {}) {
  if (!repoRoot || !workdir) throw new Error('prepareApplyWorkdir: repoRoot and workdir are required');
  if (isInside(workdir, repoRoot)) throw new Error(`refusing to prepare apply workdir ${workdir} inside repoRoot ${repoRoot}`);
  if (!fs.existsSync(path.join(workdir, '.git'))) {
    const origin = git(repoRoot, ['remote', 'get-url', 'origin']);
    fs.mkdirSync(path.dirname(workdir), { recursive: true });
    execFileSync('git', ['clone', '--quiet', origin, workdir], { stdio: ['ignore', 'pipe', 'pipe'] });
  }
  git(workdir, ['fetch', '--quiet', 'origin']);
  const branch = base || detectBase(workdir);
  git(workdir, ['checkout', '--quiet', '-B', branch, `origin/${branch}`]);
  git(workdir, ['reset', '--quiet', '--hard', `origin/${branch}`]);
  git(workdir, ['clean', '--quiet', '-fd']);
  return workdir;
}

module.exports = { resolveApplyWorkdir, prepareApplyWorkdir, resolveApplyMode, isInside };
