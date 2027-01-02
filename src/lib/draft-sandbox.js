'use strict';

// The draft sandbox's toolchain (2026-09-20, PF-Client-Portal HUB0005-01).
//
// An agentic draft runs in a fresh `git worktree add` of TRACKED files only, and node_modules is gitignored, so a JS/TS project's draft could
// never run `tsc`, `vite`, or any test. The model tried `npm install` instead: on 2026-09-19 that rewrote package-lock.json (now stripped by
// draft-side-effects.js), and on 2026-09-20 it failed outright. Plans kept stating "npx tsc --noEmit -> zero errors" as a criterion, the draft
// could not run it, and review rejected the unverified criterion (12 PF records mention this; 9 slipped through, 3 were rejected).
//
// Two halves, both here so the decision is made in one place:
//   1. copyNodeModules(): give the worktree a PRIVATE COPY of the repo's installed node_modules, when that is safe and cheap. A copy, never a
//      symlink: a stray `npm install` inside the sandbox must not write through into the shared checkout's real dependencies.
//   2. filterCriteriaForSandbox(): when the sandbox has no toolchain (no node_modules to copy, too large, switched off), drop the PLAN-DERIVED
//      criteria that require running it, deterministically -- the same way dropGitWriteCriteria / dropSingleFileScopeContradictions strip
//      criteria the sandbox cannot meet -- instead of hoping the model stops writing them. A criterion the task's author wrote is left alone.
//
// Env: AGENT_MANAGER_DRAFT_NODE_MODULES=false switches both halves off (no copy, no stripping). AGENT_MANAGER_DRAFT_NODE_MODULES_MAX_MB
// (default 800) is the largest node_modules that is copied.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { draftGitCall } = require('./draft-git.js');

const DEFAULT_MAX_MB = 800;
const DU_TIMEOUT_MS = 30_000;
const COPY_TIMEOUT_MS = 180_000;

function switchedOff(env = process.env) {
  return String(env.AGENT_MANAGER_DRAFT_NODE_MODULES || '').trim().toLowerCase() === 'false';
}

function maxMb(env = process.env) {
  const n = Number(env.AGENT_MANAGER_DRAFT_NODE_MODULES_MAX_MB);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_MB;
}

// Runs after draft test code in a review worktree, and check-ignore starts core.fsmonitor: pinned config only (lib/draft-git.js).
function checkIgnore(run, worktreeDir, rel) {
  const c = draftGitCall(['check-ignore', '-q', rel], worktreeDir);
  run('git', c.args, { cwd: worktreeDir, env: c.env, stdio: 'ignore' });
}

function isNonEmptyDir(dir) {
  try { return fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length > 0; } catch { return false; }
}

// Would a JS toolchain be expected here at all? (A Python-only repo has no package.json and nothing to strip or copy.)
function isJsProject(repoRoot) {
  try { return !!repoRoot && fs.statSync(path.join(repoRoot, 'package.json')).isFile(); } catch { return false; }
}

// repoRoot -> { mode, sizeMb?, reason? }. mode: 'copy' (a copy will be made) | 'no-project' (no package.json) | 'disabled' | 'absent'
// (no installed node_modules to copy) | 'too-large'. Cheap: one `du`. Never throws.
function planNodeModules(repoRoot, env = process.env) {
  if (!isJsProject(repoRoot)) return { mode: 'no-project', reason: 'no package.json' };
  if (switchedOff(env)) return { mode: 'disabled', reason: 'AGENT_MANAGER_DRAFT_NODE_MODULES=false' };
  const src = path.join(repoRoot, 'node_modules');
  if (!isNonEmptyDir(src)) return { mode: 'absent', reason: 'the repo has no installed node_modules' };
  let sizeMb = null;
  try {
    const kb = Number(String(execFileSync('du', ['-sk', fs.realpathSync(src)], { encoding: 'utf8', timeout: DU_TIMEOUT_MS })).split(/\s+/)[0]); // realpath: du of a symlink measures the link
    if (Number.isFinite(kb)) sizeMb = Math.round(kb / 1024);
  } catch { /* unknown size: fall through and copy under the copy timeout */ }
  if (sizeMb != null && sizeMb > maxMb(env)) return { mode: 'too-large', sizeMb, reason: `node_modules is ${sizeMb} MB (cap ${maxMb(env)} MB)` };
  return { mode: 'copy', sizeMb };
}

// True when a fresh draft worktree of this repo will have its dependencies. Same decision copyNodeModules acts on.
function sandboxHasToolchain(repoRoot, env = process.env) {
  return planNodeModules(repoRoot, env).mode === 'copy';
}

// Copies <repoRoot>/node_modules into the worktree. Skipped unless the worktree's git ignores node_modules (a repo that tracks or forgets to
// ignore it would have a 30k-file `git add -A` on the draft's diff capture). `cp -a` keeps the .bin symlinks; --reflink=auto is a free
// clone on filesystems that support it. Never throws: { copied, ms?, sizeMb?, reason? }.
function copyNodeModules(repoRoot, worktreeDir, { run = execFileSync, env = process.env } = {}) {
  const plan = planNodeModules(repoRoot, env);
  if (plan.mode !== 'copy') return { copied: false, reason: plan.reason || plan.mode };
  const started = Date.now();
  try {
    // Probe a path INSIDE node_modules: a directory-only pattern (`node_modules/`, PF's own .gitignore) does not match the bare name while the
    // directory does not exist yet, which is exactly the state of a fresh worktree.
    try { checkIgnore(run, worktreeDir, 'node_modules/.bin'); }
    catch { return { copied: false, reason: 'node_modules is not gitignored in this repo' }; }
    // realpath: if the repo's node_modules is itself a symlink, `cp -a` would copy the LINK and the sandbox would share the real tree.
    run('cp', ['-a', '--reflink=auto', fs.realpathSync(path.join(repoRoot, 'node_modules')), path.join(worktreeDir, 'node_modules')], { timeout: COPY_TIMEOUT_MS, stdio: 'ignore' });
    // The copy keeps the repo's relative links to sibling checkouts, which dangle one level deeper in the worktree: relink them (see relinkExternalLinks).
    let relinked;
    try { relinked = relinkExternalLinks(repoRoot, worktreeDir); }
    catch (e) {
      try { fs.rmSync(path.join(worktreeDir, 'node_modules'), { recursive: true, force: true }); } catch { /* best-effort */ }
      return { copied: false, reason: String((e && e.message) || e).slice(0, 300) };
    }
    return { copied: true, ms: Date.now() - started, sizeMb: plan.sizeMb, ...(relinked.length ? { relinked } : {}) };
  } catch (e) {
    // A partial copy is worse than none: the model would see a half-installed tree and blame its own change.
    try { fs.rmSync(path.join(worktreeDir, 'node_modules'), { recursive: true, force: true }); } catch { /* best-effort */ }
    return { copied: false, reason: `copy failed: ${String((e && e.message) || e).slice(0, 200)}` };
  }
}

// True when p is dir itself or lies inside it.
function sandboxPathInside(p, dir) { return p === dir || p.startsWith(dir + path.sep); }

// A relative link in the repo's node_modules whose target leaves the repo (agent-manager-hygiene: node_modules/agent-manager -> ../../agent-manager)
// dangles once cp -a copies it into a worktree, because the copy sits one folder deeper. Rewrites such links IN THE COPY ONLY to the absolute real path
// the repo link resolves to (the same folder, so nothing becomes reachable that was not already). Only the top level and one @scope level are checked;
// links that stay inside the repo (.bin, workspace links) are untouched. A link that cannot be resolved throws, and copyNodeModules reports it.
// Returns the names relinked.
function relinkExternalLinks(repoRoot, worktreeDir) {
  const relinked = [];
  const realRepo = fs.realpathSync(repoRoot);
  const srcNm = fs.realpathSync(path.join(repoRoot, 'node_modules'));
  const copyNm = path.join(worktreeDir, 'node_modules');
  const consider = (rel) => {
    const srcLink = path.join(srcNm, rel);
    const copyLink = path.join(copyNm, rel);
    let isLink = false;
    try { isLink = fs.lstatSync(copyLink).isSymbolicLink(); } catch { return; }
    if (!isLink) return;
    const linkText = fs.readlinkSync(copyLink);
    if (path.isAbsolute(linkText)) return;
    if (sandboxPathInside(path.resolve(path.dirname(srcLink), linkText), realRepo)) return;
    let real;
    try { real = fs.realpathSync(srcLink); }
    catch { throw new Error(`node_modules/${rel} links to ${linkText}, which does not resolve in the repo`); }
    try { fs.unlinkSync(copyLink); fs.symlinkSync(real, copyLink); }
    catch (e) {
      try { fs.symlinkSync(linkText, copyLink); } catch { /* best-effort restore */ }
      throw new Error(`could not relink node_modules/${rel} to ${real}: ${String((e && e.message) || e).slice(0, 120)}`);
    }
    relinked.push(rel);
  };
  for (const entry of fs.readdirSync(srcNm)) {
    if (entry.startsWith('.')) continue;
    if (entry.startsWith('@')) {
      let isDir = false;
      try { isDir = fs.lstatSync(path.join(srcNm, entry)).isDirectory(); } catch { /* not a dir */ }
      if (isDir) for (const sub of fs.readdirSync(path.join(srcNm, entry))) consider(path.join(entry, sub));
      continue;
    }
    consider(entry);
  }
  return relinked;
}

// A Python project's virtual environment (2026-10-23, chat plugin HUB0008-03). The sandbox worktree holds tracked files only and `.venv` is gitignored, so a Python
// draft could not import flask: it wrote an `app` stub to get its tests to import, reported "29 tests OK", and review rejected the claim against the real
// `ModuleNotFoundError: No module named 'flask'` in the grounding (the piece was escalated twice). Same shape as copyNodeModules: a PRIVATE COPY (a stray
// `pip install` must not write through into the shared venv), only when the repo ignores `.venv`, under the same size cap, never a partial copy. A copied venv
// works for `.venv/bin/python -m ...` and imports (CPython finds pyvenv.cfg next to the interpreter symlink); its console-script shebangs still point at the
// original, which is fine for `python -m unittest`. AGENT_MANAGER_DRAFT_VENV=false switches it off. Never throws: { copied, ms?, sizeMb?, reason? }.
function copyPythonVenv(repoRoot, worktreeDir, { run = execFileSync, env = process.env } = {}) {
  if (String(env.AGENT_MANAGER_DRAFT_VENV || '').trim().toLowerCase() === 'false') return { copied: false, reason: 'AGENT_MANAGER_DRAFT_VENV=false' };
  const src = path.join(repoRoot || '', '.venv');
  try { if (!fs.statSync(path.join(src, 'bin', 'python')).isFile() && !fs.lstatSync(path.join(src, 'bin', 'python')).isSymbolicLink()) return { copied: false, reason: 'no .venv/bin/python' }; }
  catch { return { copied: false, reason: 'the repo has no .venv with a python' }; }
  const dest = path.join(worktreeDir, '.venv');
  if (isNonEmptyDir(dest)) return { copied: true, already: true };
  const started = Date.now();
  let sizeMb = null;
  try {
    try {
      const kb = Number(String(run('du', ['-sk', fs.realpathSync(src)], { encoding: 'utf8', timeout: DU_TIMEOUT_MS })).split(/\s+/)[0]);
      if (Number.isFinite(kb)) sizeMb = Math.round(kb / 1024);
    } catch { /* unknown size: copy under the copy timeout */ }
    if (sizeMb != null && sizeMb > maxMb(env)) return { copied: false, reason: `.venv is ${sizeMb} MB (cap ${maxMb(env)} MB)`, sizeMb };
    try { checkIgnore(run, worktreeDir, '.venv/bin/python'); }
    catch { return { copied: false, reason: '.venv is not gitignored in this repo' }; }
    run('cp', ['-a', '--reflink=auto', fs.realpathSync(src), dest], { timeout: COPY_TIMEOUT_MS, stdio: 'ignore' });
    return { copied: true, ms: Date.now() - started, sizeMb };
  } catch (e) {
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* best-effort */ }
    return { copied: false, reason: `copy failed: ${String((e && e.message) || e).slice(0, 200)}` };
  }
}

// Whether a repo has a Python virtual environment to give a draft (<repoRoot>/.venv/bin/python exists). Never throws.
function repoHasPython(repoRoot) {
  try { return fs.statSync(path.join(repoRoot || '', '.venv', 'bin', 'python')).isFile(); } catch { return false; }
}

// What a worktree's virtual environment can do: <worktree>/.venv/bin/python plus whether `import unittest` and `import pytest` succeed in it, each run
// through the injected `run` with a short timeout (no real interpreter in tests). A failed import (nonzero exit) is just false for that runner; any other
// throw means the probe itself broke, so the result is { present:false }. Never throws.
const VENV_PROBE_TIMEOUT_MS = 10_000;
function describeWorktreeVenv(worktreeDir, { run = execFileSync } = {}) {
  try {
    const python = path.join(worktreeDir || '', '.venv', 'bin', 'python');
    if (!fs.statSync(python).isFile()) return { present: false };
    const importable = (mod) => {
      try { run(python, ['-c', `import ${mod}`], { cwd: worktreeDir, stdio: 'ignore', timeout: VENV_PROBE_TIMEOUT_MS }); return true; }
      catch (e) { if (e && (typeof e.status === 'number' || e.signal)) return false; throw e; }
    };
    return { present: true, python, runners: { unittest: importable('unittest'), pytest: importable('pytest') } };
  } catch { return { present: false }; }
}

// A NESTED package's node_modules (TaxHarvest/frontend/node_modules). copyNodeModules above only knows <repoRoot>/node_modules, so a monorepo's packages had no
// dependencies in the review sandbox and their tests could not run. Copied on demand (the review does it only for a package with covering tests to run): a
// per-draft copy of a 400 MB frontend tree would be paid by every task. Same safety rules as copyNodeModules: gitignored, under the size cap, private copy,
// never a partial one. Never throws: { copied, already?, ms?, sizeMb?, reason? }.
function copyPackageNodeModules(repoRoot, worktreeDir, pkgRel, { run = execFileSync, env = process.env } = {}) {
  if (!pkgRel) return copyNodeModules(repoRoot, worktreeDir, { run, env });
  if (switchedOff(env)) return { copied: false, reason: 'AGENT_MANAGER_DRAFT_NODE_MODULES=false' };
  const src = path.join(repoRoot, pkgRel, 'node_modules');
  const dest = path.join(worktreeDir, pkgRel, 'node_modules');
  if (isNonEmptyDir(dest)) return { copied: true, already: true };
  if (!isNonEmptyDir(src)) return { copied: false, reason: `${pkgRel}/node_modules is not installed in the repo (run npm ci in ${pkgRel})` };
  const started = Date.now();
  try {
    let sizeMb = null;
    try {
      const kb = Number(String(run('du', ['-sk', fs.realpathSync(src)], { encoding: 'utf8', timeout: DU_TIMEOUT_MS })).split(/\s+/)[0]);
      if (Number.isFinite(kb)) sizeMb = Math.round(kb / 1024);
    } catch { /* unknown size: copy under the copy timeout */ }
    if (sizeMb != null && sizeMb > maxMb(env)) return { copied: false, reason: `${pkgRel}/node_modules is ${sizeMb} MB (cap ${maxMb(env)} MB)`, sizeMb };
    try { checkIgnore(run, worktreeDir, `${pkgRel}/node_modules/.bin`); }
    catch { return { copied: false, reason: `${pkgRel}/node_modules is not gitignored in this repo` }; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    run('cp', ['-a', '--reflink=auto', fs.realpathSync(src), dest], { timeout: COPY_TIMEOUT_MS, stdio: 'ignore' });
    return { copied: true, ms: Date.now() - started, sizeMb };
  } catch (e) {
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* best-effort */ }
    return { copied: false, reason: `copy failed: ${String((e && e.message) || e).slice(0, 200)}` };
  }
}

// ---- dependency links to a sibling checkout (brain-dump #1745) -------------------------------------------------------------
// agent-manager-hygiene's node_modules holds ONE relative symlink, `agent-manager -> ../../agent-manager` (package.json "file:../agent-manager").
// `cp -a` of that directory leaves the link dangling in a worktree, and the review sandbox (bwrap) binds only system paths, so a hygiene test that
// requires 'agent-manager/src/...' threw before running. These two helpers let review-verify.js relink the COPY and bind the target read-only.
//
// Only CODE of the target is ever exposed: the target is usually a live checkout whose root holds agent-manager.env (dashboard and internal
// tokens), the pipeline queue and brain-dump.json, none of which a test needs.
const CODE_ENTRIES = ['package.json', 'src', 'lib', 'dist', 'index.js', 'index.cjs', 'index.mjs', 'node_modules'];

// repoRoot -> [{ name, linkPath, target }]: the symlinks directly inside <repoRoot>/node_modules (and one level inside @scope dirs) whose real path is a
// directory OUTSIDE the real node_modules tree. A link into node_modules itself (.bin, workspace-style) and a dangling link are skipped. Never throws.
function externalDependencyLinks(repoRoot) {
  const out = [];
  try {
    const nm = path.join(repoRoot, 'node_modules');
    const realNm = fs.realpathSync(nm);
    const consider = (linkPath, name) => {
      try {
        if (!fs.lstatSync(linkPath).isSymbolicLink()) return;
        const target = fs.realpathSync(linkPath); // throws for a dangling link
        if (!fs.statSync(target).isDirectory()) return;
        if (target === realNm || target.startsWith(realNm + path.sep)) return;
        out.push({ name, linkPath, target });
      } catch { /* dangling or unreadable: skip */ }
    };
    for (const entry of fs.readdirSync(nm)) {
      if (entry.startsWith('.')) continue;
      const entryPath = path.join(nm, entry);
      if (entry.startsWith('@')) {
        try { for (const sub of fs.readdirSync(entryPath)) consider(path.join(entryPath, sub), `${entry}/${sub}`); } catch { /* not a dir */ }
        continue;
      }
      consider(entryPath, entry);
    }
  } catch { return []; }
  return out;
}

// targetDir -> the existing paths among an ALLOWLIST of code entries (CODE_ENTRIES), each required to really live inside the target (an entry that is
// a symlink out of it is dropped). Nothing else is ever returned, so an env file, queue data, brain-dump.json or .git of the target stay invisible.
function codeBindPaths(targetDir) {
  const out = [];
  let realTarget;
  try { realTarget = fs.realpathSync(targetDir); } catch { return out; }
  for (const entry of CODE_ENTRIES) {
    const p = path.join(realTarget, entry);
    try {
      const real = fs.realpathSync(p);
      if (real === realTarget || real.startsWith(realTarget + path.sep)) out.push(p);
    } catch { /* absent */ }
  }
  return out;
}

// A criterion that can only be met by RUNNING the project's JS toolchain: a typecheck, build, lint, test run, or an npx/npm/yarn/pnpm command.
const TOOLCHAIN_CRITERION_RE = /\b(?:npx|npm\s+(?:run|test|ci|install|i)\b|yarn\s+[\w-]+|pnpm\s+[\w-]+|tsc\b|vitest\b|vite\b|jest\b|eslint\b|mocha\b|playwright\b|cypress\b)|\btype[- ]?check|\bnpm\s+t\b/i;

function dropToolchainCriteria(criteria) {
  const kept = []; const dropped = [];
  for (const c of criteria || []) (TOOLCHAIN_CRITERION_RE.test(String(c)) ? dropped : kept).push(c);
  return { criteria: kept, dropped };
}

// { criteria, source, repoRoot } -> { criteria, dropped }. Only plan-derived criteria are filtered, and only for a JS project whose sandbox
// will have no toolchain; every other case returns the criteria untouched.
function filterCriteriaForSandbox({ criteria, source, repoRoot, env = process.env }) {
  const list = Array.isArray(criteria) ? criteria : [];
  if (source !== 'plan-derived' || list.length === 0 || switchedOff(env)) return { criteria: list, dropped: [] };
  const plan = planNodeModules(repoRoot, env);
  if (plan.mode === 'copy' || plan.mode === 'no-project') return { criteria: list, dropped: [] };
  return dropToolchainCriteria(list);
}

module.exports = { planNodeModules, sandboxHasToolchain, copyNodeModules, copyPythonVenv, repoHasPython, describeWorktreeVenv, copyPackageNodeModules, dropToolchainCriteria, filterCriteriaForSandbox, isJsProject, externalDependencyLinks, codeBindPaths, CODE_ENTRIES, TOOLCHAIN_CRITERION_RE };
