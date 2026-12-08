'use strict';

// apply-clone-dirt.js -- tell GENERATED dirt in the apply clone apart from someone's real uncommitted work, and restore the former.
//
// Why (2026-10-09, TaxHarvest): the repo tracks 31 __pycache__/*.pyc files, so any Python run from the checkout rewrites them. For TaxHarvest the apply
// clone IS the live checkout (AGENT_MANAGER_APPLY_REPO_ROOT unset), which git-runner.js treats as shared and never self-heals, so the dirt was permanent:
// apply-retry-check's isApplyCloneClean() said "dirty" forever and ten approved, infra-held tasks never released.
//
// Scope is deliberately tiny: only an UNSTAGED modification or deletion of a tracked file whose path is a compiled Python cache is restored
// (`git checkout -- <paths>`: worktree only, index and every other file untouched). Anything else stays "other" and keeps blocking.
//
// AGENT_MANAGER_APPLY_CLONE_HEAL=off|dry-run|on (default dry-run: report what would be restored, restore nothing).

const GENERATED_RE = /(?:^|\/)__pycache__\/|\.py[co]$/;
const isGeneratedPath = (p) => GENERATED_RE.test(String(p || '').replace(/\\/g, '/'));

// Known pipeline-generated paths that the apply pipeline is allowed to
// overwrite/clean before switching branches. Updated by ops, not by
// runtime discovery. Each entry is an exact path or a prefix (paths starting
// with <prefix>/ also match).
const KNOWN_RECOVERABLE_PREFIXES = ['Docs/CHANGE_REVIEW_CANDIDATES.md'];
const { isRuntimeDataPath } = require('./runtime-data-paths.js');

// Classify dirty porcelain lines into recoverable (known pipeline paths) vs
// unattributable (anything else). Returns { recoverable: string[], unattributable: string[] }
// where each entry is the raw file path (no status prefix).
// With repoKey (a project label as listed in runtime-data-paths.js), files listed as runtime data for that repo go to
// runtimeData instead. runtimeData never adds to the hold and never clears it: only unattributable entries decide that.
function classifyDirtyPaths(porcelain, repoKey) {
  const recoverable = [];
  const unattributable = [];
  const runtimeData = [];
  for (const line of String(porcelain || '').split('\n').filter(Boolean)) {
    const file = line.slice(3).replace(/^"|"$/g, '');
    const isKnown = KNOWN_RECOVERABLE_PREFIXES.some(
      (prefix) => file === prefix || file.startsWith(prefix)
    );
    if (isKnown) {
      recoverable.push(file);
    } else if (repoKey && isRuntimeDataPath(repoKey, file)) {
      runtimeData.push(file);
    } else {
      unattributable.push(file);
    }
  }
  return { recoverable, unattributable, runtimeData };
}

// Attempt to restore known recoverable paths to their HEAD state.
// Strategy: `git checkout HEAD -- <path>` for each known path. If HEAD doesn't
// have it (e.g. new file), fall back to removing it from the index and worktree.
// Returns { restored: string[], failed: string[] }.
function restoreKnownPaths(run) {
  const restored = [];
  const failed = [];
  for (const prefix of KNOWN_RECOVERABLE_PREFIXES) {
    try {
      run(['checkout', 'HEAD', '--', prefix]);
      restored.push(prefix);
    } catch {
      try {
        run(['rm', '--cached', prefix]);
        run(['rm', '-f', prefix]);
        restored.push(prefix);
      } catch (err) {
        failed.push(prefix);
      }
    }
  }
  return { restored, failed };
}

function healMode() {
  const v = String(process.env.AGENT_MANAGER_APPLY_CLONE_HEAL || 'dry-run').toLowerCase();
  return v === 'off' || v === 'false' || v === '0' ? 'off' : v === 'on' || v === 'true' || v === '1' ? 'on' : 'dry-run';
}

// `git status --porcelain --untracked-files=no` output -> { generated: [paths], other: [raw lines], repoResult?: { reason, files, timestamp } }
//
// Known-generated dirty paths (matching GENERATED_RE) go into `generated` and
// are eligible for self-heal. Anything else stays in `other` (raw porcelain
// lines, for backward compat) AND, when present, is also summarised as a
// repo-level hold result in `repoResult` so callers can flag the whole apply
// clone as blocked on unattributable dirt without re-parsing porcelain.
function classifyStatus(porcelain) {
  const generated = [];
  const other = [];
  const unattributableFiles = [];
  for (const line of String(porcelain || '').split('\n').filter(Boolean)) {
    const x = line[0];
    const y = line[1];
    const file = line.slice(3).replace(/^"|"$/g, '');
    if (x === ' ' && (y === 'M' || y === 'D') && isGeneratedPath(file)) generated.push(file);
    else {
      other.push(line);
      unattributableFiles.push(file);
    }
  }
  const result = { generated, other };
  if (unattributableFiles.length) {
    result.repoResult = {
      reason: 'unattributable-dirt',
      files: unattributableFiles,
      timestamp: new Date().toISOString(),
    };
  }
  return result;
}

// run(args) -> stdout (throws on failure). Returns { mode, restored, wouldRestore, other }. Never throws: a failed restore leaves the file in `other`.
function healGeneratedDirt(run, { mode = healMode() } = {}) {
  const result = { mode, restored: [], wouldRestore: [], other: [], restoreError: null };
  if (mode === 'off') return result;
  let status;
  try { status = run(['status', '--porcelain', '--untracked-files=no']); } catch { return result; }
  const { generated, other } = classifyStatus(status);
  result.other = other;
  if (!generated.length) return result;
  if (mode !== 'on') { result.wouldRestore = generated; result.other = other.concat(generated.map((f) => ` M ${f}`)); return result; }
  try {
    run(['checkout', '--', ...generated]);
    result.restored = generated;
  } catch (err) {
    result.restoreError = String((err && err.message) || err);
    process.stderr.write(`apply-clone-dirt: restore of ${generated.length} generated file(s) failed: ${result.restoreError}\n`);
    result.other = other.concat(generated.map((f) => ` M ${f}`));
  }
  return result;
}

// Paths the apply clone may commit itself as one labelled triage-batch commit: Docs/<name>_CANDIDATES.md (directly under Docs/),
// anything under task-logs/ or queue/. Plain string checks only; any '..' segment is refused.
function isCandidateCommitPath(p) {
  const f = String(p || '').replace(/\\/g, '/');
  if (!f || f.split('/').includes('..')) return false;
  if (f.startsWith('task-logs/') || f.startsWith('queue/')) return true;
  if (f.startsWith('Docs/') && f.endsWith('_CANDIDATES.md')) return !f.slice(5).includes('/');
  return false;
}

module.exports = { isGeneratedPath, isCandidateCommitPath, classifyStatus, healGeneratedDirt, healMode, classifyDirtyPaths, restoreKnownPaths, KNOWN_RECOVERABLE_PREFIXES };
