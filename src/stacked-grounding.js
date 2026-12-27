'use strict';

// One shared answer to "which git ref actually represents this task's real world" --
// 2026-09-08, root-caused live: a stacked file-decompose wiring task's drafting worktree
// was built from origin/<mainBranch>, never task.stacked.branch, so it couldn't see a
// sibling's already-committed work still sitting only on the shared (not-yet-merged)
// stacked branch and wrongly reported a real file as "absent." Auditing turned up the same
// missing concept independently repeated at 5 call sites (agentic-draft-common.js,
// plan-grounding.js/task-anchor-files.js, fact-checker.js via review-task.js,
// context-trim-sweep.js, auto-confirm-review.js) -- every one of them resolves a single
// global repoRoot and never looks at task.stacked, because nothing centralized this
// decision. This module is that one place, so it only needs to be gotten right once.
//
// For a NON-stacked task (the overwhelming majority), resolveGroundingRef always returns
// null and every caller's existing behavior is completely unchanged.

const path = require('path');
const { createRealGitRunner } = require('./git-runner.js');
// Every git call in this module goes through git-env.js runGit (AC-124, rebased 2026-12-10): one place sets the env, encoding and timeout
// (AGENT_MANAGER_GIT_TIMEOUT_MS, read per call), and a call passes only what differs (maxBuffer, stdio). History: AC-151 (2026-11-18) moved the
// git env to git-env.js; AC-164's redo (2026-11-19) then added refHasBlob/refExists with their own execFileSync calls, which first broke
// (names no longer defined) and were later patched back in place; they now use runGit like the rest.
const { runGit } = require('./git-env.js');

// Returns the stacked branch's plain name (e.g. "agent/decompose-autodecomp-...") if
// `task` is a stacked child AND that branch genuinely exists on origin right now, else
// null. Reuses git-runner.js's own real adapter (the same fetch + refs/remotes/origin/*
// existence check apply-task.js's prepareStackedBranch already depends on) rather than a
// second hand-rolled check -- fetchBranch() is a best-effort fetch (never throws), so a
// network hiccup just falls back to null (matches today's behavior) instead of failing
// whatever drafting/grounding pass is asking.
// Per-tick cache key: one fetch per (repo, branch) within a tick. Shared contract with staleness-audit.js's stackedExistsAtRef.
function tickCacheKey(repoRoot, branch) {
  return `${repoRoot}\0${branch}`;
}

// Optional tickCache = { fetched: Set<string> } (created once per tick by the caller). A cache hit for this repo+branch skips
// runner.fetchBranch; a real fetch marks the key in the cache, whether or not the best-effort fetch succeeded. No cache = unchanged behavior.
function resolveGroundingRef(task, repoRoot, tickCache) {
  const branch = task && task.stacked && task.stacked.branch;
  if (!branch || !repoRoot) return null;
  const runner = createRealGitRunner(repoRoot);
  const k = tickCacheKey(repoRoot, branch);
  if (!(tickCache && tickCache.fetched.has(k))) {
    runner.fetchBranch(branch);
    if (tickCache) tickCache.fetched.add(k);
  }
  return runner.remoteBranchExists(branch) ? branch : null;
}

// Reads one file's content AT a ref, straight from git's object database -- no working
// directory touched, so this never races apply-task.js concurrently mutating the shared
// repoRoot checkout for a different task, and needs no worktree lifecycle. Returns null on
// a path that doesn't exist at that ref (mirrors a plain fs.readFileSync ENOENT -> null
// convention each caller already has), never throws for that case.
function readFileAtRef(repoRoot, ref, filePath) {
  try {
    return runGit(['show', `origin/${ref}:${filePath}`], repoRoot);
  } catch {
    return null;
  }
}

// Greps a pattern against a ref's tree -- same object-database-only property as
// readFileAtRef. `paths`, if given, scopes the search (mirrors `git grep <pattern> <ref>
// -- <paths...>`). Returns the raw matching lines (possibly empty string for no matches),
// never throws for "no matches" (git grep's own no-match exit code), only for a real error
// (e.g. the ref genuinely doesn't exist -- callers should have already checked via
// resolveGroundingRef before calling this, so that's a real bug surfaced, not swallowed).
function grepAtRef(repoRoot, ref, pattern, paths) {
  const args = ['grep', '-I', '-F', '-e', pattern, `origin/${ref}`];
  if (paths && paths.length) args.push('--', ...paths);
  try {
    return runGit(args, repoRoot);
  } catch (e) {
    // git grep exits 1 (not an error) when the ref exists but nothing matched -- exit
    // codes >1 or a missing-ref message are real failures and must not be swallowed.
    if (e.status === 1) return '';
    throw e;
  }
}

// Does a CLAIMED path exist in a ref's tree? Mirrors fact-checker.js's resolveAgainstRepoDetailed tiers against git's object database instead of
// the working tree: exact path, then each configured code dir (extraRoots) prefixed, then a unique basename match (or a unique one under an
// extraRoot when the bare basename is ambiguous). Returns the resolved repo-relative path, or null when the path is genuinely absent (or
// ambiguous) at a valid ref. Same contract as grepAtRef: an unknown/unfetched ref or any real git failure (timeout, spawn error) THROWS an
// Error naming the ref and path, so callers must catch and treat it as "unknown", not "absent".
// 2026-09-20, PF HUB0005-01: a stacked task that MODIFIES a file only its chain branch has (tileGrid.ts) was blocked 3x by the plan-target
// guard as a fabricated path, because that guard only looked at the shared checkout's working tree.
// True only when `p` is a blob (file, not directory) at origin/<ref>. Object-database lookup, no full tree listing.
// Callers must have verified the ref (refExists) first, so a git answer of non-zero here means the path is absent.
function refHasBlob(repoRoot, ref, p) {
  try {
    return runGit(['cat-file', '-t', `origin/${ref}:${p}`], repoRoot, { stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'blob';
  } catch (e) {
    if (e && typeof e.status === 'number' && !e.signal) return false;
    throw new Error(`resolveAtRef: git cat-file failed for origin/${ref}:${p}: ${e && e.message ? e.message : e}`, { cause: e });
  }
}

// True when origin/<ref> resolves to a commit. Exit 1 (--quiet, unknown ref) is false; any other failure rethrows.
function refExists(repoRoot, ref) {
  try {
    runGit(['rev-parse', '--verify', '--quiet', `origin/${ref}^{commit}`], repoRoot, { stdio: ['ignore', 'pipe', 'ignore'] });
    return true;
  } catch (e) {
    if (e && e.status === 1 && !e.signal && !e.code) return false;
    throw new Error(`resolveAtRef: git failed verifying ref '${ref}': ${e && e.message ? e.message : e}`, { cause: e });
  }
}

function resolveAtRef(repoRoot, ref, candidatePath, extraRoots = []) {
  const normalized = String(candidatePath || '').replace(/\\/g, '/').replace(/^\.?\//, '');
  if (!normalized) return null;
  if (!refExists(repoRoot, ref)) throw new Error(`resolveAtRef: ref '${ref}' not found (path '${normalized}')`);
  // Exact and extraRoot-prefixed hits are answered by direct object lookups; the full tree listing below runs only on a miss.
  if (refHasBlob(repoRoot, ref, normalized)) return normalized;
  for (const r of extraRoots || []) {
    const full = path.posix.join(String(r).replace(/\\/g, '/'), normalized);
    if (refHasBlob(repoRoot, ref, full)) return full;
  }
  let files;
  try {
    files = runGit(['ls-tree', '-r', '--name-only', `origin/${ref}`], repoRoot, { maxBuffer: 64 * 1024 * 1024 })
      .split('\n').filter(Boolean);
  } catch (e) {
    throw new Error(`resolveAtRef: git ls-tree failed for origin/${ref} (looking up ${normalized}): ${e && e.message ? e.message : e}`, { cause: e });
  }
  const base = path.posix.basename(normalized);
  const matches = files.filter((f) => path.posix.basename(f) === base);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1 && (extraRoots || []).length) {
    const roots = extraRoots.map((r) => String(r).replace(/\\/g, '/').replace(/\/$/, '') + '/');
    const preferred = matches.filter((m) => roots.some((r) => m.startsWith(r)));
    if (preferred.length === 1) return preferred[0];
  }
  return null;
}

// A repair task edits a branch that must already exist. Once that branch is merged or removed the draft would silently run on the base branch and park
// with a design question (9 of the 389 first-attempt failures, 2026-12-06..13). True only when origin positively says the branch is not there:
// `git ls-remote --exit-code` exits 2 for "no such ref"; any other failure (network, no remote) is unknown and retires nothing.
function repairTargetGone(task, repoRoot) {
  const branch = task && task.stacked && task.stacked.branch;
  if (!branch || !repoRoot) return null;
  const rawText = String((task.promptContext && task.promptContext.rawText) || '');
  if (!/^\s*REPAIR TASK for the existing branch\b/.test(rawText)) return null;
  const name = String(branch).replace(/^origin\//, '');
  try {
    runGit(['ls-remote', '--exit-code', 'origin', `refs/heads/${name}`], repoRoot, { stdio: 'ignore' });
    return null;
  } catch (e) {
    return e && e.status === 2 ? name : null;
  }
}

module.exports = { repairTargetGone, resolveGroundingRef, readFileAtRef, grepAtRef, resolveAtRef, tickCacheKey };
