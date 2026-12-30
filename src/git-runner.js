'use strict';

// Injectable git port for apply-task.js's fetch/checkout/reset/branch/add/commit/push
// sequence -- previously that sequence called execFileSync directly with no seam for a
// test double, so the single highest-consequence path in this package (the one that
// actually mutates the consumer's real git repo) had zero test coverage. Two adapters
// exist: createRealGitRunner (production, real git via child_process) and
// createFakeGitRunner (tests, in-memory call log + injectable failures) -- both implement
// the same named-operation shape below, so apply-task.js's own logic never branches on
// which one it was given.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { ungatedMainPushAllowed, assertMainWriteAllowed } = require('./lib/main-push-policy.js');
const { healGeneratedDirt, isCandidateCommitPath, buildRuntimeDataHoldText, buildNoOriginHoldText, hasOriginRemote } = require('./lib/apply-clone-dirt.js');
const { setRepoApplyHold, getRepoApplyHold } = require('./lib/repo-apply-hold.js');
const { notifyDirtyEpisode } = require('./dirty-episode-notify.js');
const { resolveProject } = require('./chat-projects.js');

// Subject of the single commit that gathers generated candidate docs left dirty in the apply clone.
const GENERATED_COMMIT_SUBJECT = 'Triage batch: generated candidate docs (auto)';
// Stages and commits only the given (already classified) paths. Uses the configured git identity when one exists;
// otherwise a fixed non-personal identity is passed inline.
function commitGeneratedDirt(run, paths) {
  run(['add', '--', ...paths]);
  let hasIdentity = true;
  try { run(['config', 'user.email']); } catch { hasIdentity = false; }
  const identity = hasIdentity ? [] : ['-c', 'user.name=agent-manager', '-c', 'user.email=agent-manager@localhost'];
  run([...identity, 'commit', '-m', GENERATED_COMMIT_SUBJECT, '--', ...paths]);
}

const { GIT_ENV } = require('./git-env.js');
const { gitTimeoutMs } = require('./lib/git-timeout.js');   // AGENT_MANAGER_GIT_TIMEOUT_MS (default 60000), read on each call
const FETCH_RETRY_PAUSE_MS = 2000;
const FETCH_RETRY_TIMEOUT_FACTOR = 3;
const { clearStaleRefLocks } = require('./lib/git-lock-utils.js');
const { healAfterGitError } = require('./lib/git-empty-files.js');
const FETCH_MAX_ATTEMPTS = 3;          // total attempts for one fetch, however timeouts and lock errors mix
const LOCK_RETRY_BASE_MS = 1_000;      // pause after the nth failed attempt on a lock error: 1 s, then 2 s
const LOCK_ERROR_RE = /cannot lock ref.*File exists|Unable to create.*\.lock.*File exists|Another git process seems to be running/i;
function isLockError(err) { return Boolean(err) && LOCK_ERROR_RE.test(String(err.message || '')); }

// Stable prefix of the error assertCleanTree() throws. apply-retry-check.js matches on it to treat the
// failure as INFRASTRUCTURE (a git-state problem, not a draft-quality one): no retry burned, no redraft.
// Thrown by resetToMain when local main and origin/main have diverged and the rescue branch could not be created.
class DivergedMainError extends Error {
  constructor({ mainBranch, remote, cause, reason = 'automatic recovery failed', localOnly = [], remoteOnly = [] }) {
    super(`resetToMain: local ${mainBranch} and ${remote} have diverged (each has commit(s) the other lacks) -- automatic recovery failed, needs a human to reconcile, not an automatic reset. Nothing was preserved; local ${mainBranch} is not reconciled with ${remote}: ${cause}`);
    this.name = 'DivergedMainError';
    this.reason = reason;
    this.localOnly = localOnly;
    this.remoteOnly = remoteOnly;
  }
}
// Returned (not thrown) by doResetToMain when the repo has no 'origin' remote, e.g. a repo whose only remote is 'legacy'.
// Checked before any mutation, so nothing is stashed, reset or fetched in that case.
const NO_ORIGIN = Object.freeze({ status: 'no-origin' });
// Short SHA list for a git rev-list range; empty array when unknown.
function revListShas(run, range) {
  try { return String(run(['rev-list', range])).split('\n').map((s) => s.trim()).filter(Boolean); } catch { return []; }
}

const DIRTY_CLONE_ERROR_PREFIX = 'apply clone is dirty';

/**
 * Detects the repo's real default branch instead of assuming "main" -- reproduced live
 * 2026-07-20: this package's own repo (agent-manager) defaults to "master", and every
 * git-branch-diff apply against it (adhoc, arch_review, arch_discovery, arch_import) was
 * silently failing at the fetch/reset step with "couldn't find remote ref main" even
 * after a draft was correctly drafted AND approved -- a pure infrastructure bug
 * unrelated to draft quality, easy to misattribute to the wrong stage when triaging a
 * blocked task. `AGENT_MANAGER_MAIN_BRANCH` wins if set (explicit override for a repo
 * with an unconventional default); otherwise tries `main` then `master` against the real
 * `origin/*` refs already in the local git object database (no network call -- this is
 * `rev-parse --verify`, not `ls-remote`), falling back to the literal string `main` only
 * if neither resolves (preserves the old behavior for a repo not yet fetched).
 * @param {string} repoRoot - Absolute path to the git repo to operate on.
 */
function detectDefaultBranch(repoRoot) {
  // origin/HEAD (the remote's own default) comes before the main-then-master guess: a repo whose real default is master can also carry a stray,
  // unrelated-history `main`, and merging into that one is refused ("unrelated histories"). Unset or dangling origin/HEAD falls through to the old order.
  let headBranch = null;
  try {
    const ref = String(execFileSync('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: repoRoot, stdio: 'pipe', encoding: 'utf8', env: GIT_ENV, timeout: gitTimeoutMs() })).trim();
    if (ref.startsWith('origin/')) headBranch = ref.slice('origin/'.length);
  } catch { /* no origin/HEAD recorded */ }
  const candidates = [process.env.AGENT_MANAGER_MAIN_BRANCH, headBranch, 'main', 'master'].filter(Boolean);
  for (const branch of candidates) {
    try {
      execFileSync('git', ['rev-parse', '--verify', `origin/${branch}`], { cwd: repoRoot, stdio: 'pipe', encoding: 'utf8', env: GIT_ENV, timeout: gitTimeoutMs() });
      return branch;
    } catch {
      continue;
    }
  }
  return 'main';
}

// A timed-out git call surfaced only as "spawnSync git ETIMEDOUT", which names neither the command nor the limit --
// 23 such failures across the apply loop (2026-09-24, 2026-09-26) could not be traced to a step. Prefix the message
// with the command and the cap; the original message stays after it, so anything matching "spawnSync git ETIMEDOUT" still does.
function annotateGitTimeout(err, args, timeoutMs) {
  if (err && err.code === 'ETIMEDOUT' && !/timed out after \d+ms/.test(String(err.message))) {
    err.message = `git ${(args || []).slice(0, 4).join(' ')} timed out after ${timeoutMs}ms (ETIMEDOUT): ${err.message}`;
  }
  return err;
}

/**
 * Production adapter: real git via child_process, against a real repoRoot on disk.
 * @param {string} repoRoot - Absolute path to the git repo to operate on.
 */
// `exec` and `sleepMs` are injectable so the retry can be tested without real git or real waiting.
function syncSleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function createRealGitRunner(repoRoot, { exec = execFileSync, sleepMs = syncSleep, lockOpts = {}, heal = healAfterGitError } = {}) {
  const mainBranch = detectDefaultBranch(repoRoot);
  function run(args, extra = {}) {
    const attempt = (timeout) => exec('git', args, { cwd: repoRoot, stdio: 'pipe', encoding: 'utf8', env: GIT_ENV, timeout, ...extra });
    const limit = gitTimeoutMs();
    // Only a FETCH is ever repeated: it is network- and disk-bound and safe to run again. A push, checkout, reset or merge that failed may have half-happened, so those run once.
    if (args[0] !== 'fetch') {
      try { return attempt(limit); } catch (e) { throw annotateGitTimeout(e, args, limit); }
    }
    // A fetch gets at most FETCH_MAX_ATTEMPTS attempts in total: a timeout is retried ONCE with a longer limit, a ref-lock error is retried with backoff. Before every attempt,
    // ref locks that are old and have no git process behind them are removed (src/lib/git-lock-utils.js; a lock that might be live is never touched). The runner stays synchronous.
    let timeout = limit;
    let timedOutOnce = false;
    let healedOnce = false;
    for (let n = 1; ; n++) {
      clearStaleRefLocks(repoRoot, lockOpts);
      try {
        return attempt(timeout);
      } catch (e) {
        if (n >= FETCH_MAX_ATTEMPTS) throw annotateGitTimeout(e, args, timeout);
        if (e && e.code === 'ETIMEDOUT' && !timedOutOnce) {
          timedOutOnce = true;
          sleepMs(FETCH_RETRY_PAUSE_MS);
          timeout = limit * FETCH_RETRY_TIMEOUT_FACTOR;
        } else if (isLockError(e)) {
          sleepMs(LOCK_RETRY_BASE_MS * Math.pow(2, n - 1));
        } else if (!healedOnce && heal(repoRoot, e).moved.length) {
          healedOnce = true;   // 0-byte refs / loose objects left by a crash were moved aside (src/lib/git-empty-files.js): fetch again at once, only once
        } else {
          throw annotateGitTimeout(e, args, timeout);
        }
      }
    }
  }
  function isAncestor(a, b) {
    try { run(['merge-base', '--is-ancestor', a, b]); return true; } catch { return false; }
  }
  // Lines of `git diff --name-only --diff-filter=U` (unmerged paths during a merge/rebase/cherry-pick conflict).
  function unmergedPaths(run) {
    try {
      const out = String(run(['diff', '--name-only', '--diff-filter=U'])).trim();
      return out ? out.split('\n').map((l) => l.trim()).filter(Boolean) : [];
    } catch { return []; }
  }
  // Pre-flight (2026-09-23/24 incident): .gitattributes names a merge driver but its COMMAND lives only in each clone's local .git/config.
  // A clone without it silently falls back to a plain text merge and the candidate-doc rebase conflicts. Log a clear warning; never throws.
  function warnIfMergeDriverMissing(probePath = 'Docs/CHANGE_REVIEW_CANDIDATES.md') {
    try {
      const out = String(run(['check-attr', 'merge', '--', probePath])).trim();
      const m = /:\s*merge:\s*(\S+)\s*$/.exec(out);
      const driver = m && m[1];
      if (!driver || ['unspecified', 'unset', 'set'].includes(driver)) return null;
      let cmd = '';
      try { cmd = String(run(['config', '--get', `merge.${driver}.driver`])).trim(); } catch { cmd = ''; }
      if (cmd) return null;
      const msg = `[git-runner] WARNING: .gitattributes names merge driver '${driver}' for ${probePath} but merge.${driver}.driver is unset in ${repoRoot}; rebases will fall back to a plain text merge. Run scripts/setup-merge-drivers.sh ${repoRoot}`;
      console.error(msg);
      return msg;
    } catch { return null; }
  }
  // A push that hits the time cap may still have landed (2026-11-04: apply's `git push` of agent/<id> timed out after 60 s while the branch was arriving on GitHub; apply recorded
  // a failure for work that was already on origin, and the sanctioned retry then collided with its own first push as a non-fast-forward: 33 minutes of a 38 minute build).
  // After a TIMED-OUT push only, ask the remote what it holds: the push succeeded exactly when the remote tip of `name` is the local tip. Any doubt (no such branch there, a
  // different tip, ls-remote or rev-parse failing) leaves the original error to be thrown. A rejection or any other push failure never gets here.
  function pushLanded(name) {
    try {
      const remoteTip = String(run(['ls-remote', '--heads', 'origin', `refs/heads/${name}`])).trim().split(/\s+/)[0];
      const localTip = String(run(['rev-parse', `refs/heads/${name}`])).trim();
      return Boolean(remoteTip) && remoteTip === localTip;
    } catch { return false; }
  }
  function pushBranch(name) {
    try {
      return run(['push', '-u', 'origin', name]);
    } catch (e) {
      if (e && e.code === 'ETIMEDOUT' && pushLanded(name)) return '';
      throw e;
    }
  }
  const pushMainGated = () => { assertMainWriteAllowed(run, mainBranch, 'git-runner:pushMain'); return pushBranch(mainBranch); };
  // True only when a diverged local branch adds NOTHING its remote counterpart lacks -- it is a duplicate of origin's content (typically the same commits under
  // different SHAs after the stale-main rebase rewrote one side), so a rescue branch would only be a stale snapshot of the rolling branch. Seen 2026-10-04/05 on
  // TaxHarvest: 12 rescue branches in ~6 h, every one a near-copy of agent/triage-queue. Two signals, either suffices: (a) `git cherry <remote> <name>` lists no '+'
  // line AND lists every local-unique commit (each has a patch-equivalent upstream; merges are invisible to cherry, so a count mismatch falls through to (b)), or (b) measured from the two branches' FORK POINT (merge-base, so shared history is not
  // counted), the lines local ADDS are a NON-EMPTY subset of the lines the remote branch adds (the rule python/dashboard/branch_verdicts.py
  // _check_redundant_snapshot applies to these branches, there measured from main). Any doubt -- a git failure, no common ancestor -- returns false and the caller
  // rescues exactly as before: a wrong 'redundant' drops work, a wrong 'not redundant' costs one extra branch. Known limit: the line-set test looks only at added
  // lines, so a local commit that duplicates added lines AND deletes lines origin kept would be judged redundant; the rolling candidate-doc branches this exists
  // for only append.
  function localAddsNothingOver(remote, name) {
    try {
      // `git cherry` skips merge commits, so "no '+' line" only proves a duplicate when it accounts for EVERY local-unique commit (a merge with its own edits would otherwise pass).
      const cherry = run(['cherry', remote, name]).split('\n').filter(Boolean);
      const uniqueCommits = Number(run(['rev-list', '--count', `${remote}..${name}`]).trim());
      if (cherry.length === uniqueCommits && !cherry.some((l) => l.startsWith('+'))) return true;
      const fork = run(['merge-base', name, remote]).trim();
      if (!fork) return false;
      const added = (ref) => new Set(run(['diff', '--unified=0', fork, ref]).split('\n')
        .filter((l) => l.startsWith('+') && !l.startsWith('+++') && l.slice(1).trim()).map((l) => l.slice(1)));
      const mine = added(name);
      if (mine.size === 0) return false;                                  // nothing added since the fork: a deletions-only change is never "a duplicate"
      const theirs = added(remote);
      for (const line of mine) if (!theirs.has(line)) return false;
      return true;
    } catch { return false; }
  }
  // A DEDICATED apply clone is the one AGENT_MANAGER_APPLY_REPO_ROOT names (never the shared
  // interactive checkout, never any other repo). Nothing legitimate is ever left uncommitted in it, so
  // uncommitted content there is always stray -- and must NOT be carried forward (see quarantineStash).
  const dedicatedApplyClone = (() => {
    const a = process.env.AGENT_MANAGER_APPLY_REPO_ROOT;
    return !!a && path.resolve(a) === path.resolve(repoRoot);
  })();
  function stashTip() {
    try { return run(['rev-parse', '-q', '--verify', 'refs/stash']).trim(); } catch { return ''; }
  }
  // 2026-09-23 (change_review backlog incident): doResetToMain used to pop its auto-stash straight back
  // onto the reset tree, so any stray content in the apply clone (test fixtures leaked into
  // Docs/*_CANDIDATES.md) rode through EVERY reset forever and kept aborting `git checkout`/`git rebase`
  // in the triage batch -- ~266 change_review tasks blocked over ~22h. In a dedicated apply clone the
  // stash is instead written to a patch under .git/ (never dirties the tree; recoverable) and dropped.
  // Returns the patch path, or null when it could not be preserved (the caller then falls back to the
  // old pop, so work is never destroyed).
  function quarantineStash() {
    try {
      const gitDir = run(['rev-parse', '--absolute-git-dir']).trim();
      const dir = path.join(gitDir, 'agent-manager-quarantine');
      fs.mkdirSync(dir, { recursive: true });
      const patch = execFileSync('git', ['stash', 'show', '-p', '--include-untracked', 'stash@{0}'], {
        cwd: repoRoot, stdio: 'pipe', encoding: 'utf8', env: GIT_ENV, timeout: gitTimeoutMs(), maxBuffer: 256 * 1024 * 1024,
      });
      if (!patch.trim()) return null;
      const file = path.join(dir, `stray-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}.patch`);
      fs.writeFileSync(file, patch);
      run(['stash', 'drop']);
      console.error(`[git-runner] QUARANTINED uncommitted content found in the dedicated apply clone (${repoRoot}) -> ${file}. Stray content there is never carried forward; find what wrote it.`);
      return file;
    } catch (e) {
      console.error(`[git-runner] could not quarantine the apply-clone stash (${e.message}); falling back to pop`);
      return null;
    }
  }
  function doResetToMain() {
    // Check for an 'origin' remote before the auto-stash, so a repo without one is not mutated and does not throw per task.
    let remotes = null;
    try { remotes = String(run(['remote'])).split('\n').map((s) => s.trim()); } catch { remotes = null; }
    if (remotes && !remotes.includes('origin')) return NO_ORIGIN;
    const stashBefore = stashTip();
    let stashOk = false;
    let stashFallback = null;
    const perFileStashes = []; // shared checkout only: untracked files also on origin's main, each stashed by name
    try {
      // A dedicated apply clone keeps stash -u (its quarantine depends on it). A shared checkout stashes tracked changes only.
      if (dedicatedApplyClone) run(['stash', 'push', '-u', '-m', `agent-manager auto-stash before reset ${new Date().toISOString()}`]);
      else run(['stash', 'push', '-m', `agent-manager auto-stash before reset ${new Date().toISOString()}`]);
      stashOk = true;
    } catch (e) {
      // 2026-11-05 (stalled-task fix): a timed-out stash used to abort the whole reset,
      // leaving the task permanently blocked because the worktree could never be cleaned.
      // Fallback: capture tracked changes as a patch, list untracked files, then force-clean
      // the worktree so the reset can proceed. The patch + untracked list live in
      // AGENT_MANAGER_STASH_BACKUP_DIR (or /tmp/agent-manager-stash-backup if unset) under a
      // timestamped subdirectory, so they survive the reset and can be recovered manually.
      const isTimeout = e && (e.code === 'ETIMEDOUT' || /timed out after \d+ms/i.test(e.message));
      if (isTimeout) {
        const recoveryDir = path.join(
          process.env.AGENT_MANAGER_STASH_BACKUP_DIR || '/tmp/agent-manager-stash-backup',
          `fallback-${Date.now()}`
        );
        fs.mkdirSync(recoveryDir, { recursive: true });
        stashFallback = { recoveryDir, savedTracked: false, savedUntracked: [] };
        try {
          const tracked = run(['diff']);
          const patchFile = path.join(recoveryDir, 'tracked-changes.patch');
          fs.writeFileSync(patchFile, tracked);
          stashFallback.savedTracked = true;
        } catch (patchErr) {
          console.error(`[git-runner] resetToMain fallback: could not capture tracked changes: ${patchErr.message}`);
        }
        try {
          const untracked = run(['ls-files', '--others', '--exclude-standard']);
          const untrackedFiles = untracked.trim() ? untracked.trim().split(/\n/) : [];
          if (untrackedFiles.length) {
            fs.writeFileSync(path.join(recoveryDir, 'untracked-files.txt'), untrackedFiles.join('\n') + '\n');
            stashFallback.savedUntracked = untrackedFiles;
          }
        } catch (untrackedErr) {
          console.error(`[git-runner] resetToMain fallback: could not list untracked files: ${untrackedErr.message}`);
        }
        // Force-clean the worktree so the reset can proceed. git reset --hard HEAD clears
        // tracked changes without touching untracked; git clean -fd clears the rest. Both
        // are worktree-only operations -- no history is rewritten.
        try { run(['reset', '--hard', 'HEAD']); } catch { /* best-effort */ }
        try { run(['clean', '-fd']); } catch { /* best-effort */ }
        console.error(
          `[git-runner] auto-stash timed out (${e.message}); fell back to patch+clean. ` +
          `Tracked changes saved: ${stashFallback.savedTracked ? 'yes' : 'no'}. ` +
          `Untracked files listed: ${stashFallback.savedUntracked.length}. ` +
          `Recover with: git apply ${path.join(recoveryDir, 'tracked-changes.patch')} && cat ${path.join(recoveryDir, 'untracked-files.txt')}`
        );
      } else {
        throw new Error(`auto-stash before resetToMain failed, reset aborted to avoid destroying work: ${e.message}`);
      }
    }
    // Shared checkout: untracked files stay in place and are named in a notice. Only one that origin's main also carries (it would block the reset)
    // is stashed by name with a pathspec, and it is put back after the reset.
    const trackedStashed = !dedicatedApplyClone && stashOk && stashTip() !== stashBefore;
    if (!dedicatedApplyClone && stashOk) {
      let untracked = [];
      try { untracked = String(run(['ls-files', '--others', '--exclude-standard'])).split('\n').map((s) => s.trim()).filter(Boolean); } catch { untracked = []; }
      if (untracked.length) {
        try { run(['fetch', 'origin', mainBranch]); } catch { /* best-effort, matches the fetch below */ }
        const left = [];
        for (const file of untracked) {
          let onMain = true;
          try { run(['cat-file', '-e', `origin/${mainBranch}:${file}`]); } catch { onMain = false; }
          if (!onMain) { left.push(file); continue; }
          run(['stash', 'push', '--include-untracked', '-m', `agent-manager auto-stash before reset: ${file}`, '--', file]);
          perFileStashes.push(file);
        }
        if (left.length) console.error(`[git-runner] resetToMain: left untracked file(s) in place in the shared checkout: ${left.join(', ')}`);
        if (perFileStashes.length) console.error(`[git-runner] resetToMain: untracked file(s) also on origin/${mainBranch} stashed by name (restored after the reset): ${perFileStashes.join(', ')}`);
      }
    }
    run(['checkout', mainBranch]);
    run(['fetch', 'origin', mainBranch]);
    const remote = `origin/${mainBranch}`;
    let divergedRescue = null; // set only when the diverged branch preserved local-only commits
    const originInLocal = isAncestor(remote, mainBranch);
    const localInOrigin = isAncestor(mainBranch, remote);
    if (originInLocal && !localInOrigin) {
      if (ungatedMainPushAllowed()) {
        try {
          assertMainWriteAllowed(run, mainBranch, 'git-runner:resetToMain:fast-forward'); run(['push', 'origin', `${mainBranch}:${mainBranch}`]);
        } catch (e) {
          throw new Error(`resetToMain: local ${mainBranch} is ahead of origin but fast-forwarding it to origin failed (push rejected -- e.g. a protected branch or a race): ${e.message}`);
        }
      } else {
        // Local main holds commits origin lacks. The old behavior pushed them to origin/main
        // unattended -- exactly what must never happen without a human gate (see
        // lib/main-push-policy.js). Preserve them on a rescue BRANCH (pushed best-effort, so a
        // reset never destroys work) and fall through to the reset. A human decides about them.
        const rescue = `agent/rescued-${mainBranch}-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}`;
        try {
          run(['branch', rescue, mainBranch]);
        } catch (e) {
          throw new Error(`resetToMain: local ${mainBranch} is ahead of origin and could not be rescued to ${rescue} before the reset: ${e.message}`);
        }
        try { run(['push', '-u', 'origin', rescue]); } catch { /* best-effort: the local rescue branch still exists */ }
        console.error(`[git-runner] local ${mainBranch} had commit(s) origin lacks; NOT pushed to ${mainBranch} (no ungated main pushes) -- kept on ${rescue} for a human to review/merge`);
      }
    } else if (!originInLocal && !localInOrigin) {
      // Diverged: preserve local-only commits on a rescue branch, then align main to origin
      // (the reset below). Main is never pushed. Throw only if the rescue itself fails.
      const stamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
      let rescue = `agent/rescued-${mainBranch}-${stamp}`;
      let preserved = null;
      try {
        let exists = true;
        try { run(['rev-parse', '--verify', '--quiet', `refs/heads/${rescue}`]); } catch { exists = false; }
        if (exists) rescue = `${rescue}-${Math.random().toString(36).slice(2, 8)}`;
        run(['branch', rescue, mainBranch]);
        const a = String(run(['rev-parse', rescue])).trim();
        const b = String(run(['rev-parse', mainBranch])).trim();
        if (!a || a !== b) throw new Error(`rescue ref ${rescue} does not match local ${mainBranch}`);
        preserved = rescue;
      } catch (e) {
        throw new DivergedMainError({ mainBranch, remote, cause: e.message, reason: 'rescue branch could not be created', localOnly: revListShas(run, `${remote}..${mainBranch}`), remoteOnly: revListShas(run, `${mainBranch}..${remote}`) });
      }
      divergedRescue = preserved;
      try { run(['push', '-u', 'origin', preserved]); } catch { /* best-effort: the local rescue branch still exists */ }
      console.error(`[git-runner] local ${mainBranch} and ${remote} were out of sync (local-only commit(s) on both sides); preserved local-only commit(s) on ${preserved} and aligning ${mainBranch} to ${remote}`);
    }
    try {
      run(['reset', '--hard', remote]);
    } catch (e) {
      if (divergedRescue) {
        throw new Error(`resetToMain: local ${mainBranch} and ${remote} have diverged -- automatic recovery failed: local-only commit(s) were preserved on ${divergedRescue}, but the reset to ${remote} failed, so local ${mainBranch} is not reconciled: ${e.message}`);
      }
      throw e;
    }
    // 2026-11-05 (stalled-task fix): if we fell back from a timed-out stash, log where the
    // work was saved so the task owner (or the next retry) knows how to recover it.
    if (stashFallback) {
      console.error(
        `[git-runner] resetToMain completed with stash fallback. ` +
        `Recover saved work: git apply ${path.join(stashFallback.recoveryDir, 'tracked-changes.patch')} 2>/dev/null; ` +
        `cat ${path.join(stashFallback.recoveryDir, 'untracked-files.txt')}`
      );
    }
    // Pop the stash created above right back onto the now-reset tree (2026-09-14, fixing
    // the "never popped" hazard this function used to carry -- see the header comment on
    // the returned object below for the full incident history). Confirmed live: the
    // dedicated AGENT_MANAGER_APPLY_REPO_ROOT worktree this runs against is never
    // interactively edited, so there is no live human WIP this could clobber -- unlike
    // the pre-2026-09-07 shape where resetToMain() ran directly against the same checkout
    // a human sometimes edits live, popping immediately was NOT safe (a stray edit could
    // ride back onto the tree right before an automated commit). "No stash entries found"
    // (the overwhelmingly common case -- nothing was stashed) is swallowed as a no-op;
    // any other pop failure (e.g. a real conflict) is logged and swallowed rather than
    // thrown -- the reset itself already succeeded, and git leaves the stash entry intact
    // on a failed pop for manual recovery, so this can never make things worse than the
    // old never-popped behavior, only better.
    if (!dedicatedApplyClone) {
      // Shared checkout: put back each per-file stash (newest on top first), then the tracked-changes stash.
      for (let i = perFileStashes.length - 1; i >= 0; i--) {
        try {
          run(['checkout', 'stash@{0}^3', '--', perFileStashes[i]]);
          run(['stash', 'drop']);
        } catch (e) {
          console.error(`[git-runner] could not restore ${perFileStashes[i]} from its auto-stash (entry left in place for manual recovery): ${e.message}`);
          return;
        }
      }
      if (!trackedStashed) return;
      try {
        run(['stash', 'pop']);
      } catch (e) {
        const msg = e.stderr ? e.stderr.toString() : e.message;
        if (!/no stash entries found/i.test(msg)) console.error(`[git-runner] stash pop after resetToMain failed (stash entry left in place for manual recovery): ${msg}`);
      }
      return;
    }
    const stashCreated = stashTip() !== '' && stashTip() !== stashBefore;
    if (dedicatedApplyClone && stashCreated && quarantineStash()) return;
    // Pop only the stash THIS reset created. Popping the tip unconditionally brought back an OLDER labelled quarantine stash (the apply.sh
    // dirty-clone quarantine, a failed-apply quarantine) onto the clean tree on every later reset, which is how quarantined files kept
    // reappearing in the apply copy and could be staged into the next apply (2026-12-13).
    if (!stashCreated) return;
    try {
      run(['stash', 'pop']);
    } catch (e) {
      const msg = e.stderr ? e.stderr.toString() : e.message;
      if (!/no stash entries found/i.test(msg)) {
        console.error(`[git-runner] stash pop after resetToMain failed (stash entry left in place for manual recovery): ${msg}`);
      }
    }
  }
  // Runs body(), then returns the checkout to the branch it started on (an agent/* start returns to mainBranch). Plain checkout only:
  // never --force, reset --hard, clean, stash or branch -D. A dirty tree is left exactly as it is and reported.
  let checkoutStuckLine = null;
  function withReturnToStartBranch(body) {
    checkoutStuckLine = null;
    const start = String(run(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    let result;
    let bodyError = null;
    try { result = body(); } catch (e) { bodyError = e; }
    if (start && start !== 'HEAD') {
      const target = start.startsWith('agent/') ? mainBranch : start;
      let dirty = null;
      try { dirty = String(run(['status', '--porcelain'])).trim(); } catch (e) { console.error(`[git-runner] status failed; not returning to ${target}: ${e.message}`); }
      if (dirty === '') {
        try { run(['checkout', target]); } catch (e) {
          console.error(`[git-runner] could not return to ${target} from ${start}: ${e.stderr ? e.stderr.toString() : e.message}`);
          checkoutStuckLine = `checkout stuck on ${repoRoot}: ${start}`;
          console.error(checkoutStuckLine);
        }
      } else if (dirty) {
        console.error(`[git-runner] uncommitted changes on ${start}`);
      }
    }
    if (bodyError) throw bodyError;
    return result;
  }

  return {
    mainBranch,
    fetchMain: () => run(['fetch', '--prune', 'origin', mainBranch]),
    // Auto-stash before the hard reset instead of silently destroying uncommitted work --
    // this exact `git reset --hard` wiped real, unrecoverable work TWICE in one session
    // (see docs/pipeline-incident-2026-07-19.md and its 2026-07-21 repeat) because this
    // repo is sometimes edited live in the same working tree the pipeline operates on.
    // `-u` includes untracked files. Stashing when there's nothing to stash is a harmless
    // no-op (git prints "No local changes to save", exits 0) -- no separate status check
    // needed. A stash failure (e.g. an in-progress merge/rebase) must not silently fall
    // through to the destructive reset below, so it's re-thrown with context rather than
    // swallowed.
    //
    // FIXED (2026-09-14, was a HAZARD since 2026-09-03): the stash created above is now
    // popped right after the hard reset (see doResetToMain()) instead of being left as a
    // graveyard -- so any untracked/tracked content swept up here round-trips back onto
    // the tree instead of silently vanishing. This used to matter enormously: when
    // pipelineDir === repoRoot, every pipeline runtime-state file lands inside repoRoot,
    // and 90 scanner false-positive suppressions were lost this way over 3 days before
    // the ledgers were ignored. src/pipeline-state-gitignored.test.js still enforces the
    // getConfig()-path .gitignore invariant as defense-in-depth (a state file that's
    // git-ignored is never even stashed in the first place, `git stash -u` skips it
    // outright), independent of this pop fix.
    resetToMain: doResetToMain,
    // Batch pre-flight (2026-09-23): the gated triage batch switches branches with `checkout -B` and
    // `rebase`, both of which abort on a dirty tracked file -- and used to do so once PER TASK, one
    // blocked task each. quarantineDirtyTree() self-heals a dedicated apply clone (no-op elsewhere);
    // assertCleanTree() then fails the batch once, up front, with a stable, recognisable message.
    quarantineDirtyTree: () => {
      if (!dedicatedApplyClone) return null;
      // No stash here any more: assertCleanTree() either commits generated candidate docs as one labelled commit,
      // or stops apply and leaves every dirty file where it is. Nothing is moved out of the tree first.
      return null;
    },
    assertCleanTree: () => {
      // Compiled-cache dirt (tracked __pycache__/*.pyc rewritten by any Python run) is restored first; see lib/apply-clone-dirt.js.
      const healed = healGeneratedDirt(run);
      if (healed.restored.length) console.error(`[git-runner] restored ${healed.restored.length} generated file(s) in ${repoRoot}: ${healed.restored.slice(0, 5).join(', ')}`);
      else if (healed.wouldRestore.length) console.error(`[git-runner] (dry-run) would restore ${healed.wouldRestore.length} generated file(s) in ${repoRoot}: ${healed.wouldRestore.slice(0, 5).join(', ')}`);
      const status = run(['status', '--porcelain', '--untracked-files=no']);
      if (!status.trim()) return; // clean -- proceed
      // Generated candidate docs (Docs/*_CANDIDATES.md, task-logs/, queue/) are committed as one labelled commit and apply
      // continues. If any other tracked file is dirty, nothing is committed, restored or stashed: the throw below stops apply.
      const dirtyFiles = status.split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^"|"$/g, ''));
      if (dirtyFiles.every(isCandidateCommitPath)) {
        commitGeneratedDirt(run, dirtyFiles);
        const committed = run(['status', '--porcelain', '--untracked-files=no']);
        if (!committed.trim()) {
          console.error(`[git-runner] committed ${dirtyFiles.length} generated candidate file(s) in ${repoRoot}: ${dirtyFiles.slice(0, 5).join(', ')}`);
          return;
        }
      }
      // Try known-paths recovery first: if all dirty paths are pipeline-generated
      // (match KNOWN_RECOVERABLE_PREFIXES), restore them and re-check.
      const { classifyDirtyPaths, restoreKnownPaths } = require('./lib/apply-clone-dirt.js');
      // Derive the project label (repoKey) from repoRoot for runtime data classification.
      // Unknown keys cause isRuntimeDataPath to return false, so this is safe for any repo.
      const resolved = resolveProject(repoRoot);
      const repoKey = resolved.error ? null : resolved.project.label;
      const { recoverable, unattributable, runtimeData } = classifyDirtyPaths(status, repoKey);
      if (unattributable.length === 0 && recoverable.length > 0) {
        // All dirty paths are known pipeline artifacts -- restore them.
        const { restored, failed } = restoreKnownPaths(run);
        if (restored.length) console.error(`[git-runner] restored ${restored.length} known recoverable path(s) in ${repoRoot}: ${restored.join(', ')}`);
        // Re-check after recovery.
        const status2 = run(['status', '--porcelain', '--untracked-files=no']);
        if (!status2.trim()) return; // recovered successfully
        // Defensive: still dirty after recovery -- fall through to the generic error.
      }
      // If only runtime data files are dirty (no unattributable), offer the one-line fix
      // and set a hold. The hold is deduplicated by setRepoApplyHold (one per repo).
      // Notify on the first hold only (one per episode).
      if (unattributable.length === 0 && runtimeData.length > 0) {
        const holdText = buildRuntimeDataHoldText(runtimeData, repoRoot);
        const alreadyHeld = getRepoApplyHold(repoRoot);
        setRepoApplyHold(repoRoot, { reason: 'runtime-data-dirt', files: runtimeData, at: new Date().toISOString() });
        if (!alreadyHeld) notifyDirtyEpisode(repoRoot, { files: runtimeData, reason: 'runtime-data-dirt' });
        throw new Error(`${DIRTY_CLONE_ERROR_PREFIX} (tracked runtime data: ${runtimeData.join(', ')}) -- ${holdText}`);
      }
      // Check for no-origin remote: if the repo has no 'origin', set a hold and fail.
      // This is deduplicated to one hold per repo by setRepoApplyHold.
      if (!hasOriginRemote(run)) {
        const holdText = buildNoOriginHoldText(repoRoot);
        setRepoApplyHold(repoRoot, { reason: 'no-origin-remote', files: [], at: new Date().toISOString() });
        throw new Error(`${DIRTY_CLONE_ERROR_PREFIX} -- ${holdText}`);
      }
      // Unattributable dirt remains (or recovery didn't fully clean).
      const files = unattributable.length > 0
        ? unattributable.slice(0, 8).join(', ')
        : status.split('\n').map((l) => l.slice(3)).slice(0, 8).join(', ');
      throw new Error(`${DIRTY_CLONE_ERROR_PREFIX} (uncommitted tracked changes: ${files}) -- refusing to switch branches; this is a git-state problem, not a draft problem. Find what wrote to ${repoRoot} and clean it.`);
    },
    createBranch: (name) => run(['checkout', '-b', name]),
    checkoutMain: () => run(['checkout', mainBranch]),
    // Checkout an EXISTING branch (stacked file-decompose: move N+1 rides on top of the
    // branch move N already committed to, so it must not reset it away).
    checkoutBranch: (name) => run(['checkout', name]),
    // The commit a local branch points at, or null. Read only.
    headSha: (name) => {
      try { return String(run(['rev-parse', '--verify', `refs/heads/${name}`])).trim() || null; } catch (e) { return null; }
    },
    branchExists: (name) => {
      try { run(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]); return true; }
      catch { return false; }
    },
    // 2026-09-08, added alongside prepareStackedBranch below -- checks the REMOTE copy
    // specifically (refs/remotes/origin/<name>), distinct from branchExists' local-only
    // check. A caller must never treat "a local ref with this name exists" as proof the
    // branch is real/current -- see prepareStackedBranch's own header for the incident.
    remoteBranchExists: (name) => {
      try { run(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`]); return true; }
      catch { return false; }
    },
    // Best-effort fetch of one non-main branch (stacked decompose: pick up a prior step's
    // commit if this host's local ref is behind or missing). A failure is non-fatal.
    fetchBranch: (name) => {
      try { return run(['fetch', 'origin', name]); } catch (e) {
        console.error(`[git-runner] fetchBranch(${name}) failed: ${e && e.message}`);
        return null;
      }
    },
    // Batched fetch: ONE `git fetch origin <branches...>` for the whole list. Returns Map<branch, boolean>. `timeoutMs` is required and is the limit for this
    // call; run()'s own fetch retry does not change it. Git fails the whole command when ANY listed ref is missing, so the result cannot say which ref failed:
    // every listed branch is marked false (fail-closed) and the git error is logged to stderr.
    fetchBranches: (targetRoot, branches, timeoutMs) => {
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('fetchBranches: timeoutMs must be a positive number of milliseconds');
      if (path.resolve(String(targetRoot)) !== path.resolve(repoRoot)) throw new Error(`fetchBranches: repoRoot ${targetRoot} does not match this runner's root ${repoRoot}`);
      const list = [...new Set(branches || [])];
      const result = new Map();
      if (list.length === 0) return result;
      try {
        run(['fetch', 'origin', ...list], { timeout: timeoutMs });
        for (const b of list) result.set(b, true);
      } catch (e) {
        console.error(`[git-runner] fetchBranches(${list.join(', ')}) failed: ${e && e.message}`);
        for (const b of list) result.set(b, false);
      }
      return result;
    },
    // Reset-or-create a local branch to track origin/<name> exactly (stacked decompose,
    // when the local ref is missing or stale but origin has the prior step's commit).
    checkoutTracking: (name) => run(['checkout', '-B', name, `origin/${name}`]),
    deleteBranch: (name) => run(['branch', '-D', name]),
    // 2026-09-08, Grimmethy: "harden it properly with tests" -- root-caused live: apply-
    // task.js's stacked-decompose handling (seq > 1) used to trust branchExists(name)
    // (a LOCAL-only check) as proof the branch was safe to check out, with no check that
    // the local copy was actually current. A 5-day-old, unrelated local branch with the
    // SAME name -- leftover cruft, origin's real copy long since merged and deleted --
    // made every apply attempt check out that stale tree and then fail to apply a diff
    // computed against current main, identically, every single retry (not a race; a
    // permanently wrong decision that would never self-correct). This is the single,
    // self-contained decision resetToMain() already models for the analogous "is my
    // local copy of mainBranch safe to sync from origin" question -- same ahead/behind/
    // diverged reasoning, applied here to a per-hub scratch branch instead:
    //   - origin has it, local doesn't (or local ⊆ origin, i.e. stale/behind/identical):
    //     sync local to origin's tip. Always safe -- local has nothing origin lacks.
    //   - origin has it AND local is STRICTLY ahead (real unpushed commits, e.g. a prior
    //     step's own push failed after a successful commit): trust local as-is, matching
    //     the old default behavior -- never silently discard real unpushed work.
    //   - origin has it and the two have diverged: surface loudly for a human, exactly
    //     like resetToMain's own diverged case -- never guess which side to keep.
    //   - origin doesn't have it, but local descends from CURRENT main: plausibly real,
    //     unpushed work from a step whose push never even started -- trust it.
    //   - origin doesn't have it, and local (if any) does NOT descend from current main:
    //     this is the exact stale-branch case that caused the incident. Discard any such
    //     local branch and fall back to resetToMain() + a fresh branch off it, the same
    //     "the whole prior chain already merged" fallback the seq===1 path already uses
    //     (2026-09-07 reasoning) -- now reached by an actual staleness check instead of
    //     by trusting whatever name happens to exist locally.
    warnIfMergeDriverMissing,
    prepareStackedBranch: (name) => {
      warnIfMergeDriverMissing();
      try {
        run(['fetch', 'origin', name]);
      } catch {
        // Best-effort, matches fetchBranch. But a fetch of a branch that was DELETED on the
        // remote fails without pruning this clone's own refs/remotes/origin/<name>, and the
        // remoteExists check below reads that stale ref as "origin has it". Confirmed live
        // 2026-09-25: a human discarded agent/triage-queue on the remote, this clone's stale
        // tracking ref (never `fetch --prune`d) made the next batch rebuild it from the old
        // tip, rebase it onto main and push the discarded commits straight back -- three
        // times in three hours. ls-remote exit 2 = "no such ref on the remote" (any other
        // failure, e.g. the network being down, proves nothing, so the ref is left alone).
        let gone = false;
        try { run(['ls-remote', '--exit-code', '--heads', 'origin', name]); } catch (e) { gone = e && e.status === 2; }
        if (gone) { try { run(['update-ref', '-d', `refs/remotes/origin/${name}`]); } catch { /* already absent */ } }
      }
      const remote = `origin/${name}`;
      const remoteExists = (() => {
        try { run(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}`]); return true; } catch { return false; }
      })();
      const localExists = (() => {
        try { run(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]); return true; } catch { return false; }
      })();
      if (remoteExists) {
        if (localExists) {
          const originInLocal = isAncestor(remote, name); // origin ⊆ local (local ahead or equal)
          const localInOrigin = isAncestor(name, remote); // local ⊆ origin (local behind or equal)
          if (originInLocal && !localInOrigin) {
            run(['checkout', name]); // real unpushed commits -- trust local as-is.
            return;
          }
          if (!originInLocal && !localInOrigin) {
            // 2026-09-24: this used to throw and block the whole rolling branch (every
            // candidate queued behind it) until a human noticed and manually reconciled it
            // -- confirmed live twice in two days: a human created a rescue branch for
            // agent/triage-queue by hand on 2026-09-23, then FOUR more identical blocks hit
            // on 2026-09-24 before someone repeated the same manual fix. Local's unique
            // commit(s) are real, already-reviewed work -- never silently discarded (the
            // same "rescue, don't drop" principle doResetToMain's own ahead-of-origin
            // branch above already applies to mainBranch itself): preserve them on a
            // timestamped rescue branch, pushed best-effort, then reset local to origin's
            // tip and let the pipeline continue. A human can still recover the rescue
            // branch's content later; nothing downstream has to wait on them noticing
            // first.
            if (localAddsNothingOver(remote, name)) {
              console.error(`[git-runner] prepareStackedBranch: local ${name} had diverged from ${remote} but adds nothing origin lacks (a duplicate of origin's content) -- resetting without a rescue branch`);
              run(['checkout', '-B', name, remote]);
              return;
            }
            const rescue = `${name}-rescued-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}`;
            try { run(['branch', rescue, name]); } catch { /* best-effort: proceed even if the rescue branch itself couldn't be created */ }
            try { run(['push', '-u', 'origin', rescue]); } catch { /* best-effort: the local rescue branch still exists even if the push fails */ }
            console.error(`[git-runner] prepareStackedBranch: local ${name} and ${remote} had diverged; local's unique commit(s) rescued to ${rescue} (pushed best-effort) -- resetting ${name} to ${remote} and continuing`);
            run(['checkout', '-B', name, remote]);
            return;
          }
        }
        // A ROLLING branch (e.g. TRIAGE_BRANCH) is never explicitly rebased on its own (it is brought up to main by the MERGE below) --
        // apply-main-batch.js's own header says so plainly ("based on whatever main was
        // when it was first created and is never rebased"). Every branch of the logic
        // above only ever compares LOCAL to REMOTE; none of it ever asks whether the
        // REMOTE copy itself has fallen behind current main. Root-caused live 2026-09-22:
        // a human merged the branch and deleted it, but a near-concurrent apply cycle
        // recreated it (a real race, or simply this same "trust origin blindly" gap on an
        // OLDER cycle, well before that merge) anchored to a point of main from TWO DAYS
        // earlier -- every apply after that just kept stacking onto that same stale
        // lineage, silently re-including commits that had already separately landed on
        // main (identical SHAs -- confirmed live), one of which was a finding a human had
        // explicitly retracted as a false positive after the fact.
        try { run(['fetch', 'origin', mainBranch]); } catch { /* best-effort, matches fetchMain elsewhere */ }
        if (!isAncestor(`origin/${mainBranch}`, remote)) {
          // MERGE main in first; the rebase is only the fallback (brain dump bd-1791228522460, 2026-10-05). The rebase this used to do EVERY time rewrote only the LOCAL branch and nothing pushed the
          // rewrite, so origin never contained main and this block re-fired on EVERY tick: a tick with a batch had its plain push rejected (non-fast-forward) and
          // retryPushAfterRebase rebased the commits back onto the old origin tip; a tick with nothing to commit left the rewrite unpushed and the next tick saw
          // two-sided divergence (the `-rescued-` branches, 18 in ~11 h on TaxHarvest; the reflog of the local branch shows the pattern). A merge only ADVANCES the
          // branch: the push is a fast-forward, no SHA is rewritten, and main is an ancestor of origin after the first tick. Local ends strictly ahead of origin by one
          // merge commit, which the 'trust local' path above already handles on the next call.
          run(['checkout', '-B', name, remote]);
          let failureStep = null;
          let failurePaths = [];
          try {
            run(['merge', '--no-edit', `origin/${mainBranch}`]);
            return;
          } catch (mergeErr) {
            try { failureStep = 'merge'; failurePaths = unmergedPaths(run); } catch { /* best-effort */ }
            try { run(['merge', '--abort']); } catch { /* best-effort */ }
            // A single three-way merge can conflict where the commit-by-commit rebase would not: the rolling branch may already carry changes that main later received
            // under other SHAs (the rebase drops those as already applied; replayed on real TaxHarvest refs the merge conflicted on adjacent removals in
            // frontend/src/api/properties.ts where the rebase succeeded). Falling back to the rebase keeps that case working exactly as it did before; only a conflict
            // BOTH ways needs a human. (The rebase path still rewrites only the local branch -- the old loop -- but is now the rare path, not every tick.)
            try {
              run(['rebase', `origin/${mainBranch}`]);
              console.error(`[git-runner] prepareStackedBranch: merging ${mainBranch} into ${name} conflicted; rebased onto ${mainBranch} instead (the rebase drops commits main already carries): ${String(mergeErr && mergeErr.message).split('\n')[0].slice(0, 160)}`);
              return;
            } catch (e) {
              try { failureStep = 'rebase'; failurePaths = unmergedPaths(run); } catch { /* best-effort */ }
              try { run(['rebase', '--abort']); } catch { /* best-effort */ }
              // Both merge and rebase failed -- try to rebuild the stacked branch
              // from current main, replaying only the commits that are still unique.
              // The rebuild either succeeds (and the branch is pushed) or throws a
              // 'stale point' error with the conflicting paths appended, so the task
              // is never left in a bare 'needs a human' block.
              const { rebuildStaleStackedBranch } = require('./lib/rebuildStaleStackedBranch.js');
              try {
                rebuildStaleStackedBranch({ run, name, remote, mainBranch });
              } catch (rebuildErr) {
                // Prepend the original failing step and paths so the error names the
                // exact step that failed (merge | rebase | cherry-pick) and the
                // conflicting paths, not just the generic 'stale point' wording.
                const step = failureStep || 'cherry-pick';
                const reason = failurePaths.length
                  ? `conflicting paths: ${failurePaths.join(', ')}`
                  : 'no conflicting paths reported';
                rebuildErr.message = `prepareStackedBranch: ${step} failed: ${reason} -- ${rebuildErr.message}`;
                throw rebuildErr;
              }
              return;
            }
          }
        }
        run(['checkout', '-B', name, remote]); // local missing, or ⊆ origin (stale/behind/identical); remote itself is current
        return;
      }
      if (localExists && isAncestor(`origin/${mainBranch}`, name)) {
        run(['checkout', name]); // no remote copy, but local is real work off current main
        return;
      }
      // No remote copy, and no trustworthy local copy -- discard any stale local branch
      // and start this step fresh off current main (2026-09-07 fallback reasoning: origin
      // having nothing can only mean the whole prior chain already merged).
      if (localExists) { try { run(['branch', '-D', name]); } catch { /* best-effort */ } }
      doResetToMain();
      run(['checkout', '-b', name]);
    },
    // True when origin already has this branch AND it carries commits main lacks -- i.e. pushed, unmerged work that recreating the
    // branch off main would throw away (the next push is then rejected non-fast-forward, identically on every retry). A branch that
    // is merged into main (or gone from origin) is not "work to keep": the caller may start fresh off main.
    remoteHasUnmergedWork: (name) => {
      try { run(['fetch', 'origin', name]); } catch { /* best-effort, matches fetchBranch */ }
      const remote = `origin/${name}`;
      try { run(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}`]); } catch { return false; }
      return !isAncestor(remote, `origin/${mainBranch}`);
    },
    // Drops candidate blocks main already retracted from the CURRENT branch's Docs/*_CANDIDATES.md and commits the removal (its own commit, pushed
    // with the next batch). Paired repair for the merge driver's old ignore-deletions bug -- see src/lib/prune-retracted-candidates.js. Never throws.
    pruneRetractedCandidates: () => require('./lib/prune-retracted-candidates.js').pruneRetractedCandidates({ repoRoot, git: run, mainRef: `origin/${mainBranch}` }),
    add: (files) => run(['add', ...files]),
    // Every path in the index that differs from HEAD, one per entry (no rename pairing, so a rename lists both names).
    stagedFiles: () => String(run(['diff', '--cached', '--name-only', '--no-renames', '-z'])).split('\0').filter(Boolean),
    // Moves exactly these paths (staged or not, tracked or untracked) into a labelled stash. Never deletes: `git stash list` shows it.
    quarantinePaths: (paths, label) => {
      run(['stash', 'push', '-u', '-m', label, '--', ...paths]);
      return label;
    },
    // Moves everything uncommitted (untracked included) into one labelled stash; null when the tree was already clean.
    quarantineWorkingTree: (label) => {
      if (!dedicatedApplyClone) return null; // a shared checkout's uncommitted work is the operator's: only the dedicated apply clone is emptied
      const dirty = String(run(['status', '--porcelain', '--untracked-files=normal'])).trim();
      if (!dirty) return null;
      run(['stash', 'push', '-u', '-m', label]);
      return label;
    },
    commit: (messageFilePath) => run(['commit', '-F', messageFilePath]),
    push: (branchName) => (branchName === mainBranch ? pushMainGated() : pushBranch(branchName)),
    // 2026-09-24: closes the specific gap that produced two real incidents (a human
    // manually rescuing agent/triage-queue by hand on 2026-09-23, then four more identical
    // blocks on 2026-09-24) -- an ordinary non-fast-forward push rejection (origin moved
    // between this run's fetch and its own push, e.g. a different apply tick landed first)
    // used to leave the just-committed local commit orphaned for prepareStackedBranch's
    // NEXT call to find as genuine two-sided divergence. Most rejections on this branch are
    // exactly this ordinary race on simple, non-conflicting appends (different lines of the
    // same candidate doc, not real code) and resolve cleanly with a rebase. Returns true
    // once the push actually lands; false if the rebase itself hits a real conflict (left
    // aborted, tree unchanged) -- the caller's existing "kept local, not rolled back"
    // fallback still covers that case.
    retryPushAfterRebase: (name, attempts = 2) => withReturnToStartBranch(() => {
      for (let i = 0; i < attempts; i++) {
        try { run(['fetch', 'origin', name]); } catch { /* best-effort */ }
        try {
          run(['rebase', `origin/${name}`]);
        } catch (e) {
          try { run(['rebase', '--abort']); } catch { /* best-effort */ }
          return false;
        }
        try {
          run(['push', '-u', 'origin', name]);
          return true;
        } catch { /* origin moved again -- retry */ }
      }
      return false;
    }),
    // Plain re-push of a kept local branch after a failed push (no fetch or rebase, unlike retryPushAfterRebase): true once a push lands.
    retryPush: (name, attempts = 2) => {
      for (let i = 0; i < attempts; i++) {
        try {
          run(['push', '-u', 'origin', name]);
          return true;
        } catch { /* try again */ }
      }
      return false;
    },
    // Pushes the main branch directly -- distinct from push(branchName) above, which
    // pushes a throwaway agent/<id> branch. Used by apply-task.js's direct-to-main path
    // for domains whose apply is a low-risk, additive-only doc append (arch_discovery,
    // arch_import candidate lists) rather than real application code: those don't need
    // per-task branch isolation, and resetToMain()'s hard reset to origin/<mainBranch>
    // would otherwise silently destroy an un-pushed local commit on the very next apply
    // -- confirmed live 2026-08-16, see apply-task.js's own comment on this path.
    pushMain: pushMainGated,
    // Test handle only: the private return-to-start-branch wrapper, so its missing-branch case can be exercised directly.
    _withReturnToStartBranch: withReturnToStartBranch,
    // The 'checkout stuck on <repo>: <branch>' line from the last withReturnToStartBranch run, or null when it returned cleanly.
    checkoutStuck: () => checkoutStuckLine,
  };
}

/**
 * Test double: no real git process, no real repo. Records every call in `.calls` (in
 * invocation order) so a test can assert on sequencing, and optionally throws on a
 * specific named operation (via `failOn`) to simulate e.g. a push failure after a
 * successful commit -- the exact scenario apply-task.js's rollback path exists for.
 * @param {object} [opts]
 * @param {string} [opts.failOn] - Operation name (e.g. 'push') that should throw.
 * @param {string} [opts.failMessage] - Error message for the injected failure.
 */
function createFakeGitRunner(opts = {}) {
  const { failOn = null, failMessage = 'simulated git failure' } = opts;
  const calls = [];
  function record(name, ...args) {
    calls.push({ name, args });
    if (name === failOn) throw new Error(failMessage);
  }
  return {
    calls,
    mainBranch: opts.mainBranch || 'main',
    fetchMain: () => record('fetchMain'),
    resetToMain: () => record('resetToMain'),
    quarantineDirtyTree: () => { record('quarantineDirtyTree'); return null; },
    assertCleanTree: () => {
      record('assertCleanTree');
      if (opts.dirtyTree) throw new Error(`${DIRTY_CLONE_ERROR_PREFIX} (uncommitted tracked changes: ${opts.dirtyTree}) -- simulated`);
    },
    createBranch: (name) => record('createBranch', name),
    checkoutMain: () => record('checkoutMain'),
    checkoutBranch: (name) => record('checkoutBranch', name),
    branchExists: (name) => {
      record('branchExists', name);
      return (opts.existingBranches || []).includes(name);
    },
    remoteBranchExists: (name) => {
      record('remoteBranchExists', name);
      return (opts.remoteBranches || []).includes(name);
    },
    fetchBranch: (name) => record('fetchBranch', name),
    fetchBranches: (targetRoot, branches, timeoutMs) => {
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('fetchBranches: timeoutMs must be a positive number of milliseconds');
      const list = [...new Set(branches || [])];
      record('fetchBranches', list.join(' '));
      const failed = new Set(opts.unfetchableBranches || []);
      return new Map(list.map((b) => [b, !failed.has(b)]));
    },
    checkoutTracking: (name) => record('checkoutTracking', name),
    deleteBranch: (name) => record('deleteBranch', name),
    // Fake decision logic mirroring the real adapter's prepareStackedBranch (see its own
    // header) -- driven by opts.remoteBranches / opts.existingBranches (already used for
    // remoteBranchExists/branchExists above) plus opts.isAncestorFn(a, b), since a fake
    // runner has no real git objects to compute ancestry against. Each resolved outcome
    // records the SAME sub-operation name the real adapter's own git call would represent
    // (checkoutBranch / checkoutTracking / resetToMain+createBranch), so an apply-task
    // test can assert on the outcome exactly like it already does for every other path.
    prepareStackedBranch: (name) => {
      record('prepareStackedBranch', name);
      const remoteExists = (opts.remoteBranches || []).includes(name);
      const localExists = (opts.existingBranches || []).includes(name);
      const isAncestor = opts.isAncestorFn || (() => false);
      const remote = `origin/${name}`;
      if (remoteExists) {
        if (localExists) {
          const originInLocal = isAncestor(remote, name);
          const localInOrigin = isAncestor(name, remote);
          if (originInLocal && !localInOrigin) {
            record('checkoutBranch', name);
            return;
          }
          if (!originInLocal && !localInOrigin) {
            // Mirrors the real adapter's rescue-and-reset (2026-09-24): record the rescue
            // as its own named op so a test can assert it happened, then behave like the
            // "remote is current" sync below -- never throw.
            record('rescueDivergedBranch', name);
            record('checkoutTracking', name);
            return;
          }
        }
        record('checkoutTracking', name);
        return;
      }
      if (localExists && isAncestor(`origin/${opts.mainBranch || 'main'}`, name)) {
        record('checkoutBranch', name);
        return;
      }
      if (localExists) record('deleteBranch', name);
      record('resetToMain');
      record('createBranch', name);
    },
    remoteHasUnmergedWork: (name) => {
      record('remoteHasUnmergedWork', name);
      if (!(opts.remoteBranches || []).includes(name)) return false;
      const isAncestor = opts.isAncestorFn || (() => false);
      return !isAncestor(`origin/${name}`, `origin/${opts.mainBranch || 'main'}`);
    },
    pruneRetractedCandidates: () => { record('pruneRetractedCandidates'); return { pruned: [], committed: false }; },
    add: (files) => record('add', files),
    // opts.stagedFiles: what the fake index holds after add (null = report exactly what was added, so existing call-order tests are unchanged).
    stagedFiles: () => (Array.isArray(opts.stagedFiles) ? opts.stagedFiles : null),
    quarantinePaths: (paths, label) => { record('quarantinePaths', paths, label); return label; },
    quarantineWorkingTree: (label) => { if (opts.recordQuarantine) record('quarantineWorkingTree', label); return label; },
    commit: (messageFilePath) => record('commit', messageFilePath),
    push: (branchName) => record('push', branchName),
    // Mirrors the real adapter's retryPushAfterRebase (2026-09-24). Defaults to "the retry
    // doesn't help" so every existing push-failure test keeps its old behavior unchanged;
    // a test exercising the new recovery path passes opts.retryPushSucceeds: true.
    retryPushAfterRebase: (name) => {
      record('retryPushAfterRebase', name);
      return opts.retryPushSucceeds === true;
    },
    // Mirrors the real adapter's retryPush: true only when opts.retryPushSucceeds is true, so every earlier push-failure test keeps its behaviour.
    retryPush: (name) => {
      calls.push({ name: 'retryPush', args: [name] });
      return opts.retryPushSucceeds === true;
    },
    pushMain: () => record('pushMain'),
  };
}

module.exports = { createRealGitRunner, createFakeGitRunner, detectDefaultBranch, annotateGitTimeout, DIRTY_CLONE_ERROR_PREFIX, DivergedMainError, NO_ORIGIN };
