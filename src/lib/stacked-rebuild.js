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
        }
        failedPaths = conflicts;
        try { run(['cherry-pick', '--abort']); } catch { /* best-effort */ }
        break;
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
  throw new Error(
    `prepareStackedBranch: ${remote} is based on a stale point of ${mainBranch} (main has moved on since this rolling branch was last built) and neither merging the current ${mainBranch} into it nor rebasing its still-unmerged commits onto it worked -- needs a human to reconcile, not an automatic sync: merge-aware rebase and cherry-pick replay both conflicted (old tip kept on ${rescue}); conflicting paths: ${paths.length ? paths.join(', ') : '(unknown)'}`,
  );
}

module.exports = { rebuildStaleStackedBranch, keptCommitShas };
