'use strict';

const { StackedRebuildFailure } = require('./stacked-rebuild-failure.js');

// Rebuild a stale stacked (rolling) branch from current main, replaying only the commits still unique to the old branch.
// Used when both merge and rebase sync of a stale rolling branch fail, so the task is not left blocked for a human.
//   1. Rescue the old tip to ${name}-rescued-<ts> (pushed best-effort) so nothing is lost.
//   2. Merge-aware replay: `git rebase --rebase-merges origin/<main>` on a copy of the old tip. Shared-docs conflicts are
//      resolved and the rebase continued, but only while the unmerged set shrinks on each pass. Success makes it the branch.
//   3. Fallback: cherry-pick the '+' lines of `git cherry origin/<main> <old tip>` in order; commits that become empty are skipped.
//   4. Both fail: restore the branch from the rescue ref, list the conflicted files (dry-run merge) and throw a
//      StackedRebuildFailure carrying the task id, step, paths, rescue branch and any failed rebase --abort error.
//   5. Publish with --force-with-lease pinned to the old tip, on this one rolling branch only (never main).

/** SHAs of the '+' lines of `git cherry` output, in input order ('-' and blank lines ignored). */
function keptCommitShas(cherryOutput) {
  const kept = [];
  for (const rawLine of String(cherryOutput || '').split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('+ ')) continue;
    const sha = line.slice(2).trim().split(/\s+/)[0];
    if (sha) kept.push(sha);
  }
  return kept;
}

const lines = (out) => String(out || '').split('\n').map((l) => l.trim()).filter(Boolean);

const errorLine = (e) => String(e && e.message ? e.message : e).split('\n')[0].slice(0, 160);

function unmergedPaths(run) {
  try { return lines(run(['diff', '--name-only', '--diff-filter=U'])); } catch { return []; }
}

// Paths that are shared, append-only generated docs -- every task that touches them writes
// the same file, so a stacked rebuild will always cherry-pick them in conflict. These are
// safe to auto-resolve by taking the incoming change (theirs): the next writer re-derives
// the full file from source of truth anyway, and the old content is preserved in the rescue
// ref. Without this list the rebuild fails on a non-transient conflict and the task lands
// in needs-clarification after exhausting its redraft attempts.
const SHARED_DOCS_PATHS = new Set([
  'Docs/ARCH_IMPORT_CANDIDATES.md',
  'Docs/ARCH_REVIEW_CANDIDATES.md',
  'docs/candidates/arch-import-candidates.md',
  'docs/candidates/arch-review-candidates.md',
]);

// True when every path in `conflicts` is a known shared-generated doc that can be safely
// auto-resolved by taking the incoming change. Returns false if any path is outside the
// list so a real code conflict still aborts the rebuild.
function isAutoResolveableConflict(conflicts) {
  if (!conflicts || conflicts.length === 0) return false;
  return conflicts.every((p) => SHARED_DOCS_PATHS.has(p));
}

// The single place shared-docs --theirs resolution happens. Takes the incoming version of every
// conflicted path, then runs continueArgs (cherry-pick --continue or rebase --continue).
// Never aborts: the caller decides, because a rebase --continue can stop again on a later commit.
function resolveSharedDocsConflicts({ run, conflicts, continueArgs }) {
  if (!isAutoResolveableConflict(conflicts)) {
    return { ok: false, error: new Error('conflict set includes a path outside SHARED_DOCS_PATHS') };
  }
  try {
    for (const p of conflicts) {
      run(['checkout', '--theirs', p]);
      run(['add', p]);
    }
    run(continueArgs);
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error };
  }
}

// Merge-aware replay. Returns { ok, paths, reason, abortError }. A failed rebase --abort is
// returned, not swallowed, so the caller can report it.
function tryRebaseMerges({ run, name, mainRef, oldSha }) {
  try {
    run(['checkout', '-B', name, oldSha]);
  } catch {
    return { ok: false, paths: [], reason: 'checkout of the old tip failed', abortError: null };
  }
  try {
    run(['rebase', '--rebase-merges', mainRef]);
    return { ok: true, paths: [], reason: '', abortError: null };
  } catch { /* stopped on a conflict; resolve below */ }

  let prev = Infinity;
  let paths = [];
  let reason = '';
  for (;;) {
    const conflicts = unmergedPaths(run);
    paths = conflicts;
    if (conflicts.length === 0) { reason = 'rebase stopped without unmerged paths'; break; }
    if (conflicts.length >= prev) {
      reason = `no progress: unmerged set did not shrink (${conflicts.length} path(s) still unmerged)`;
      break;
    }
    if (!isAutoResolveableConflict(conflicts)) { reason = 'non-shared conflict during rebase'; break; }
    prev = conflicts.length;
    const resolved = resolveSharedDocsConflicts({ run, conflicts, continueArgs: ['rebase', '--continue'] });
    if (resolved.ok) return { ok: true, paths: [], reason: '', abortError: null };
    // rebase --continue stopped on a later commit, or the resolve failed: re-read the unmerged set next pass.
  }
  let abortError = null;
  try { run(['rebase', '--abort']); } catch (error) { abortError = error; }
  return { ok: false, paths, reason, abortError };
}

// Dry-run merge of the old tip onto main to list the conflicted files; always leaves no merge in progress.
function dryRunConflictPaths({ run, mainRef, oldSha }) {
  let paths = [];
  try {
    run(['checkout', '--detach', mainRef]);
    try { run(['merge', '--no-commit', '--no-ff', oldSha]); } catch { /* conflicts expected */ }
    paths = unmergedPaths(run);
  } catch { /* best-effort */ }
  try { run(['merge', '--abort']); } catch { /* best-effort */ }
  return paths;
}

function rebuildStaleStackedBranch({ run, name, remote, mainBranch, taskId }) {
  const mainRef = `origin/${mainBranch}`;
  const oldSha = String(run(['rev-parse', remote])).trim();
  const rescue = `${name}-rescued-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}`;

  // Step 1: rescue.
  try { run(['branch', rescue, oldSha]); } catch { /* best-effort */ }
  try { run(['push', '-u', 'origin', rescue]); } catch { /* best-effort */ }

  const publish = () => {
    try {
      run(['push', `--force-with-lease=${name}:${oldSha}`, 'origin', name]);
    } catch (e) {
      console.error(`[git-runner] prepareStackedBranch: rebuilt ${name} locally (old tip rescued to ${rescue}) but the lease push failed: ${errorLine(e)}`);
    }
  };

  const fail = (step, paths, reason, abortError) => {
    const failure = new StackedRebuildFailure({ taskId, step, conflictingPaths: paths, rescueBranch: rescue });
    failure.reason = reason;
    failure.rebaseAbortError = abortError || null;
    return failure;
  };

  // Step 2: merge-aware replay.
  const rebase = tryRebaseMerges({ run, name, mainRef, oldSha });
  if (rebase.ok) {
    console.error(`[git-runner] prepareStackedBranch: ${remote} was stale; rebuilt ${name} on ${mainBranch} with a merge-preserving rebase (old tip rescued to ${rescue})`);
    publish();
    return;
  }
  if (rebase.abortError) {
    // The repo may still be mid-rebase, so do not stack the cherry-pick fallback on top of it.
    console.error(`[git-runner] prepareStackedBranch: rebase --abort failed after ${rebase.reason}: ${errorLine(rebase.abortError)}`);
    throw fail('rebase', rebase.paths, rebase.reason, rebase.abortError);
  }

  // Step 3: cherry-pick the commits main does not already carry.
  let kept = [];
  try { kept = keptCommitShas(run(['cherry', mainRef, oldSha])); } catch { kept = null; }
  let failedPaths = null;
  let failReason = rebase.reason;
  if (kept) {
    run(['checkout', '-B', name, mainRef]);
    for (const sha of kept) {
      try {
        run(['cherry-pick', sha]);
      } catch {
        const conflicts = unmergedPaths(run);
        if (conflicts.length === 0) {
          // Became empty: its change already landed in main. Skip it.
          try { run(['cherry-pick', '--skip']); continue; } catch { /* fall through to abort */ }
          failedPaths = [];
          failReason = 'cherry-pick became empty and --skip failed';
          try { run(['cherry-pick', '--abort']); } catch { /* best-effort */ }
          break;
        }
        if (isAutoResolveableConflict(conflicts)) {
          const resolved = resolveSharedDocsConflicts({ run, conflicts, continueArgs: ['cherry-pick', '--continue', '--no-edit'] });
          if (resolved.ok) continue;
          failReason = 'shared-docs resolve failed during cherry-pick';
        } else {
          failReason = 'non-shared conflict during cherry-pick';
        }
        failedPaths = conflicts;
        try { run(['cherry-pick', '--abort']); } catch { /* best-effort */ }
        break;
      }
    }
  } else {
    failedPaths = [];
    failReason = `${rebase.reason}; git cherry failed`;
  }

  if (failedPaths === null) {
    console.error(`[git-runner] prepareStackedBranch: ${remote} was stale; rebuilt ${name} on ${mainBranch} by replaying ${kept.length} unmerged commit(s) (old tip rescued to ${rescue})`);
    publish();
    return;
  }

  // Step 4: both failed. Report the files, restore from the rescue ref.
  const dry = dryRunConflictPaths({ run, mainRef, oldSha });
  try { run(['checkout', '-B', name, rescue]); } catch { try { run(['checkout', '-B', name, oldSha]); } catch { /* best-effort */ } }
  const paths = [...new Set([...failedPaths, ...rebase.paths, ...dry])];
  const stepName = kept && kept.length > 0 ? 'cherry-pick' : 'rebase';
  throw fail(stepName, paths, failReason, rebase.abortError);
}

function prepareStackedBranch({ run, name, remote, mainBranch }, taskId) {
  return rebuildStaleStackedBranch({ run, name, remote, mainBranch, taskId });
}

module.exports = { rebuildStaleStackedBranch, prepareStackedBranch, keptCommitShas };
