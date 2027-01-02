'use strict';

// Rebuild a stale stacked (rolling) branch from current main, replaying only the commits still unique to the old branch.
// Used when both merge and rebase sync of a stale rolling branch fail, so the task is not left blocked for a human.
//   1. Rescue the old tip to ${name}-rescued-<ts> (pushed best-effort) so nothing is lost.
//   2. Merge-aware replay: `git rebase --rebase-merges origin/<main>` on a copy of the old tip; success makes it the branch.
//   3. Fallback: cherry-pick the '+' lines of `git cherry origin/<main> <old tip>` in order; commits that become empty are skipped.
//   4. Both fail: restore the branch from the rescue ref, compute conflicting paths (dry-run merge) and throw the stale-master
//      error with 'conflicting paths: a, b' appended.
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

function unmergedPaths(run) {
  try { return lines(run(['diff', '--name-only', '--diff-filter=U'])); } catch { return []; }
}

function tryRebaseMerges({ run, name, mainRef, oldSha }) {
  try {
    run(['checkout', '-B', name, oldSha]);
    run(['rebase', '--rebase-merges', mainRef]);
    return true;
  } catch {
    try { run(['rebase', '--abort']); } catch { /* best-effort */ }
    return false;
  }
}

// Dry-run merge of the old tip onto main to list conflicting paths; always leaves no merge in progress.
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

// Paths that are shared, append-only generated docs -- every task that touches them writes
// the same file, so a stacked rebuild will always cherry-pick them in conflict. These are
// safe to auto-resolve by taking the incoming change (theirs): the next writer re-derives
// the full file from source of truth anyway, and the old content is preserved in the rescue
// ref. Without this list the rebuild fails on a non-transient conflict and the task lands
// in needs-clarification after exhausting its redraft attempts.
const SHARED_DOCS_PATHS = new Set([
  'Docs/ARCH_IMPORT_CANDIDATES.md',
  'Docs/ARCH_REVIEW_CANDIDATES.md',
  'Docs/CHANGE_REVIEW_CANDIDATES.md',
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

// Resolve a cherry-pick conflict on shared docs by taking the incoming version for every
// conflicted path, then continue the cherry-pick sequence. Returns true on success, false
// if the follow-up add/continue failed (branch left in an inconsistent state).
function autoResolveSharedDocsConflict({ run, conflicts }) {
  try {
    for (const p of conflicts) {
      run(['checkout', '--theirs', p]);
      run(['add', p]);
    }
    run(['cherry-pick', '--continue', '--no-edit']);
    return true;
  } catch {
    try { run(['cherry-pick', '--abort']); } catch { /* best-effort */ }
    return false;
  }
}

function rebuildStaleStackedBranch({ run, name, remote, mainBranch }) {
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
      console.error(`[git-runner] prepareStackedBranch: rebuilt ${name} locally (old tip rescued to ${rescue}) but the lease push failed: ${String(e && e.message).split('\n')[0].slice(0, 160)}`);
    }
  };

  // Step 2: merge-aware replay.
  if (tryRebaseMerges({ run, name, mainRef, oldSha })) {
    console.error(`[git-runner] prepareStackedBranch: ${remote} was stale; rebuilt ${name} on ${mainBranch} with a merge-preserving rebase (old tip rescued to ${rescue})`);
    publish();
    return;
  }

  // Step 3: cherry-pick the commits main does not already carry.
  let kept = [];
  try { kept = keptCommitShas(run(['cherry', mainRef, oldSha])); } catch { kept = null; }
  let failedPaths = null;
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
        } else if (isAutoResolveableConflict(conflicts)) {
          // Shared generated doc: take the incoming change and keep going.
          if (!autoResolveSharedDocsConflict({ run, conflicts })) {
            failedPaths = conflicts;
            break;
          }
          continue;
        } else {
          failedPaths = conflicts;
          try { run(['cherry-pick', '--abort']); } catch { /* best-effort */ }
          break;
        }
      }
    }
  } else {
    failedPaths = [];
  }

  if (failedPaths === null) {
    console.error(`[git-runner] prepareStackedBranch: ${remote} was stale; rebuilt ${name} on ${mainBranch} by replaying ${kept.length} unmerged commit(s) (old tip rescued to ${rescue})`);
    publish();
    return;
  }

  // Step 4: both failed. Report paths, restore from the rescue ref.
  const dry = dryRunConflictPaths({ run, mainRef, oldSha });
  try { run(['checkout', '-B', name, rescue]); } catch { try { run(['checkout', '-B', name, oldSha]); } catch { /* best-effort */ } }
  const paths = [...new Set([...failedPaths, ...dry])];
  const stepName = kept && kept.length > 0 ? 'cherry-pick' : 'rebase';
  const reason = paths.length ? `conflicting paths: ${paths.join(', ')}` : 'no conflicting paths reported';
  throw new Error(
    `prepareStackedBranch: ${stepName} failed: ${reason} (old tip kept on ${rescue})`,
  );
}

function prepareStackedBranch({ run, name, remote, mainBranch }) {
  return rebuildStaleStackedBranch({ run, name, remote, mainBranch });
}

module.exports = { rebuildStaleStackedBranch, prepareStackedBranch, keptCommitShas };
