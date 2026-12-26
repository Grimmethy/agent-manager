'use strict';

// apply-main-batch.js -- extracted from src/apply-task.js ([[hub-task-integration]] node-module decompose).

const fs = require('fs');
const path = require('path');
const { ensureRegistered } = require('../config.js');
const { getRegisteredSource, resolveSourceName } = require('../task-source-registry.js');
const { createRealGitRunner } = require('../git-runner.js');
const { writeTaskLogFile, taskLogRelPath, taskComputeForLog } = require('../task-log-store.js');
require('../task-sources.js');
const { TRIAGE_BRANCH, ungatedMainPushAllowed } = require('./main-push-policy.js');
const { coAuthorTrailer, usesGroupB, applyCandidateSplit, writeArtifact, closeOriginatingBrainDumpEntry, assertStageableFiles, emptyDigestSkip } = require('./apply-core.js');
const { checkRemoteExists } = require('./git-remote-check.js');

// Single source of truth for the direct-to-main eligibility check. Both the batch loop and
// mainPartition() route through here so the lookup and predicate cannot drift apart.
function isDirectToMainEligible(task) {
  const reg = getRegisteredSource(resolveSourceName(task));
  return { eligible: !!(reg && reg.directToMain === true) };
}

// Wrapper around closeOriginatingBrainDumpEntry that normalizes the reason string to a
// consistent format (ensuring it ends with ' -- Task: X') and centralizes the call.
// AC-808.
function recordApplyOutcome(task, brainDumpPath, reason) {
  // Normalize: ensure reason ends with ' -- Task: X' if not already present
  const normalizedReason = reason.endsWith(` -- Task: ${task.id}`)
    ? reason
    : `${reason} -- Task: ${task.id}`;
  closeOriginatingBrainDumpEntry(task, brainDumpPath, normalizedReason);
}

// Handle artifact state outcomes (stale, skipped, needsConfirmation) and return whether
// the artifact was handled (true) or should proceed to staging (false). Extracted from
// applyDirectToMainBatchOnBranch to decouple error-handling logic from the main loop.
// AC-807.
function handleArtifactOutcome(task, artifact, results, brainDumpPath) {
  // HUB0092 · 2/3: a source.apply that saw its source move past the approved draft
  // (apply-group-a.js's stale guard: {skipped:true, stale:true, success:false}) used
  // to be swallowed by the `artifact.skipped` branch below and recorded as
  // succeeded:true -- the task landed in done/ as if the CURRENT file state had been
  // reviewed and shipped, when in fact nothing was applied. (Sibling 1/3's guard in
  // recordApplyOutcome was abandoned, so this inline check is the last gate before
  // the success branch.) Route every stale artifact to the non-success shape the
  // single-task path already uses for stale results (apply-group-a.js:51):
  // succeeded:false, so recordApplyOutcome files it apply-failed, not applied.
  if (artifact && artifact.stale === true) {
    results[task.id] = { succeeded: false, stale: true, reason: artifact.reason || 'stale apply result -- source changed after approval, nothing applied' };
    return true;
  }
  if (artifact && artifact.skipped) {
    results[task.id] = { succeeded: true, doneMarker: artifact.reason };
    recordApplyOutcome(task, brainDumpPath, artifact.reason);
    return true;
  }
  if (artifact && artifact.needsConfirmation) {
    results[task.id] = artifact; // -> awaiting-confirm/, nothing staged for this one
    return true;
  }
  return false;
}

// The shared checkout must never be left on the triage branch. That branch is based on whatever main was when it was first created and is only brought up to date by merging main in on the next apply tick (never rebased: a rewritten branch was never pushed and looped, see git-runner.js prepareStackedBranch), so a
// checkout parked on it (2026-09-20, PF: 4 h, 40 commits behind main) makes every read of "the repo" (plan grounding, review's live content, the staleness
// sweep) see ancient code: false "file absent" flags, stale rejections. Only the single fully-successful path used to return to main; a batch that staged
// nothing, a failed commit, or a failed push stayed on the branch. This wrapper returns to main on EVERY exit once the triage branch has been entered.
// (Ungated mode resets to main itself.) The pushed-or-local commit lives on the branch ref, so leaving the branch loses nothing.
function applyDirectToMainBatch(tasks, { repoRoot, pipelineDir, secondBrainDir, brainDumpPath, gitRunner = createRealGitRunner(repoRoot) } = {}) {
  // Compute gating flags BEFORE validation so the pre-flight can decide which methods are required.
  const gated = !ungatedMainPushAllowed();
  const hasOrigin = checkRemoteExists('origin', { cwd: repoRoot });
  
  // Pre-flight validation: check only methods that will actually be called in this execution path.
  // Unconditional checks for methods always called at the top of this function.
  const alwaysRequired = ['quarantineDirtyTree', 'assertCleanTree'];
  for (const method of alwaysRequired) {
    if (typeof gitRunner[method] !== 'function') {
      throw new Error(`gitRunner is missing required method: ${method}. The gitRunner implementation appears incomplete -- see apply-main-batch.js for the full method contract.`);
    }
  }
  // Conditional checks for methods called only in specific paths.
  if (hasOrigin && gated) {
    if (typeof gitRunner.push !== 'function') {
      throw new Error('gitRunner is missing required method: push (needed in gated path with origin)');
    }
    if (typeof gitRunner.retryPushAfterRebase !== 'function') {
      throw new Error('gitRunner is missing required method: retryPushAfterRebase (needed in gated path)');
    }
    if (typeof gitRunner.pruneRetractedCandidates !== 'function') {
      throw new Error('gitRunner is missing required method: pruneRetractedCandidates (needed in gated path)');
    }
  }
  if (!gated) {
    if (typeof gitRunner.pushMain !== 'function') {
      throw new Error('gitRunner is missing required method: pushMain (needed in ungated path)');
    }
  }
  const state = { enteredTriageBranch: false };
  try {
    const out = applyDirectToMainBatchOnBranch(tasks, { repoRoot, pipelineDir, secondBrainDir, brainDumpPath, gitRunner, state });
    // A failed return to the start branch is reported on the result (and was logged by the wrapper), so it lands in the task history.
    const stuck = typeof gitRunner.checkoutStuck === 'function' ? gitRunner.checkoutStuck() : null;
    if (stuck && out && typeof out === 'object') out.checkoutStuck = stuck;
    return out;
  } finally {
    if (state.enteredTriageBranch) {
      try { gitRunner.checkoutMain(); } catch { /* the next apply resets anyway */ }
    }
  }
}

function applyDirectToMainBatchOnBranch(tasks, { repoRoot, pipelineDir, secondBrainDir, brainDumpPath, gitRunner, state }) {
  const results = {};
  const eligible = [];
  for (const task of tasks) {
    if (isDirectToMainEligible(task).eligible) {
      eligible.push(task);
    } else {
      results[task.id] = { succeeded: false, reason: 'source is not directToMain -- must be applied individually, not in the triage batch' };
    }
  }
  if (eligible.length === 0) return { results, committed: false };

  // Gated (default): append onto the rolling TRIAGE_BRANCH, never main -- see main-push-policy.js.
  // prepareStackedBranch syncs it from origin if it exists (earlier unmerged batches stay on it),
  // or starts it fresh off current main (also after a human merged + deleted it).
  const gated = !ungatedMainPushAllowed();
  // 2026-09-25: local-only clones have no origin remote; fetching would fail. Probe once
  // and skip the fetch (and downstream push) when origin is missing, marking the commit
  // as local-only so downstream task-disposition does not treat it as shipped.
  const hasOrigin = checkRemoteExists('origin', { cwd: repoRoot });
  if (hasOrigin) {
    // Preflight: resolve the origin host before fetching, so an unreachable host fails early with
    // a diagnostic naming it. The batch is synchronous, so this uses getent rather than dns.promises.
    {
      const { execFileSync } = require('child_process');
      const { TransientRemoteError } = require('./transient-remote-error');
      const originUrl = String(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: repoRoot, encoding: 'utf8' })).trim();
      const preHost = (originUrl.match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:\s]+)/i) || [])[1];
      if (preHost) {
        try {
          execFileSync('getent', ['hosts', preHost], { stdio: 'pipe', encoding: 'utf8' });
        } catch (lookupErr) {
          const detail = String((lookupErr && (lookupErr.stderr || lookupErr.message)) || '').trim();
          throw new TransientRemoteError('remote host ' + preHost + ' did not resolve before batch apply: ' + detail, { host: preHost, gitError: detail, taskIds: tasks.map((t) => t.id) });
        }
      }
    }
    try {
      gitRunner.fetchMain();
    } catch (fetchErr) {
      const { TransientRemoteError, isNetworkSignature, hostFromGitError } = require('./transient-remote-error');
      const gitError = String(fetchErr && fetchErr.message);
      // Network signatures include "Could not resolve host", ETIMEDOUT, and connection failures.
      // These are classified as TransientRemoteError so the task can be retried.
      if (!isNetworkSignature(gitError)) throw fetchErr;
      const host = hostFromGitError(gitError);
      throw new TransientRemoteError('remote unreachable during batch apply' + (host ? ': ' + host : '') + ': ' + gitError, { host, gitError, taskIds: tasks.map((t) => t.id) });
    }
  }
  if (gated) {
    // Pre-flight BEFORE entering the branch: a dirty apply clone aborts prepareStackedBranch's `checkout -B` / `rebase`
    // (2026-09-23: ~266 change_review tasks blocked one-by-one on it). Self-heal a dedicated clone, else fail once, loudly.
    gitRunner.quarantineDirtyTree();
    gitRunner.assertCleanTree();
    state.enteredTriageBranch = true;
    try {
      gitRunner.prepareStackedBranch(TRIAGE_BRANCH);
    } catch (prepErr) {
      // 2026-11-03: prepareStackedBranch can fail with a stale-master conflict (e.g. two tasks
      // edit the same Docs/ARCH_IMPORT_CANDIDATES.md). The old branch tip is rescued to
      // ${TRIAGE_BRANCH}-rescued-<ts> by git-runner.js, so nothing is lost, but the batch must
      // not crash: mark every task as failed with the conflict info so task-disposition can
      // report it cleanly instead of leaving them in needs-clarification with a raw crash message.
      const conflictMatch = String(prepErr && prepErr.message).match(/conflicting paths: ([\s\S]+?)(?: \(old tip| $)/);
      const conflictingPaths = conflictMatch ? conflictMatch[1].trim() : 'unknown';
      const rescuedMatch = String(prepErr && prepErr.message).match(/old tip kept on ([^\s)]+)/);
      const rescuedRef = rescuedMatch ? rescuedMatch[1] : null;
      for (const task of eligible) {
        results[task.id] = {
          succeeded: false,
          reason: `stacked branch rebuild failed: ${conflictingPaths} (rescued to ${rescuedRef || 'unknown ref'})`,
          conflictPaths: conflictingPaths,
          rescuedRef: rescuedRef,
        };
      }
      console.error(`[apply-main-batch] prepareStackedBranch failed for ${eligible.length} task(s): ${prepErr.message}`);
      return { results, committed: false, conflict: true };
    }
    // Drop candidate blocks main already retracted that this branch still carries (the merge driver used to keep them; see
    // src/lib/prune-retracted-candidates.js). Best-effort and never fatal: a failure here must not block the batch.
    try {
      const pruned = gitRunner.pruneRetractedCandidates();
      if (pruned && pruned.committed) console.error(`[apply-main-batch] pruned retracted candidate(s) from ${TRIAGE_BRANCH}: ${pruned.pruned.map((p) => `${p.doc} ${p.ids.map((i) => `AC-${i}`).join(',')}`).join('; ')}`);
    } catch (e) { console.error(`[apply-main-batch] pruneRetractedCandidates failed (ignored): ${String(e && e.message).split('\n')[0].slice(0, 200)}`); }
  } else gitRunner.resetToMain();

  const staged = [];
  for (const task of eligible) {
    try {
      const written = writeArtifact(task, repoRoot, pipelineDir);
      const artifact = emptyDigestSkip(task, written) || written;
      if (handleArtifactOutcome(task, artifact, results, brainDumpPath)) {
        continue;
      }
      const files = artifact.files || [artifact.file];
      assertStageableFiles(task, files);
      // 2026-09-16: task-logs/ is gitignored (see task-log-store.js's own 2026-09-15
      // RE-EVALUATED header -- it can retain a task's full rawText/implementResponse
      // verbatim, which for a brain_dump-derived task is the user's own free-typed
      // personal/business note content, and this repo is public). apply-task.js's
      // single-task path was updated to only write it to disk, never stage it -- this
      // batch path was missed, so EVERY batched directToMain apply (arch_discovery,
      // arch_review, observability_review, ...) started failing `git add` with "The
      // following paths are ignored by one of your .gitignore files: task-logs" the
      // moment a task whose artifact needed staging reached here, root-caused live via
      // a real stuck task (arch-discovery-community-15) that got approved at review and
      // then failed at apply with exactly this error, looping on requeue forever since
      // the failure is deterministic. writeTaskLogFile still writes the file to disk
      // (for the user's own local reference, and so the commit message's `Task-Log:`
      // line below still points somewhere real); it just never joins `files` here.
      const taskLogRel = writeTaskLogFile(repoRoot, task, { compute: taskComputeForLog(pipelineDir, task.id) }); // HUB0280-04: stamp the recorded model compute
      gitRunner.add(files);
      staged.push({ task, files, taskLogRel });
    } catch (e) {
      // This task's append threw. Its file may carry a partial trailing line -- cosmetic
      // in an append-only markdown candidate doc and visible in review; not worth a
      // resetToMain here (that would discard every sibling's already-good append too).
      results[task.id] = { succeeded: false, reason: `writeArtifact failed: ${e.message}` };
    }
  }

  if (staged.length === 0) return { results, committed: false };

  const msgPath = path.join(require('os').tmpdir(), `apply-batch-msg-${process.pid}.txt`);
  const commitMessage = [
    `Triage batch: ${staged.length} candidate-doc update(s)`,
    '',
    ...staged.map((s) => `- ${s.task.title} (task ${s.task.id})`),
    '',
    ...staged.map((s) => `Task-Log: ${s.taskLogRel}`),
    '',
    coAuthorTrailer(staged[0].task),
  ].join('\n');
  fs.writeFileSync(msgPath, commitMessage);
  try {
    gitRunner.commit(msgPath);
  } finally {
    fs.unlinkSync(msgPath);
  }

  // 2026-09-25: unified commit outcome. When origin is missing (local-only clone), skip
  // push entirely and mark as local. Otherwise, push according to gated/ungated policy.
  const projectName = path.basename(repoRoot);
  if (!hasOrigin) {
    // Local-only path: commit exists, but no remote to push to. Mark as local so
    // downstream task-disposition does not treat it as shipped.
    // Gated: the commit sits on TRIAGE_BRANCH (prepareStackedBranch built it there), never on main.
    // Report that truthfully so the brain-dump entry does not close as "Applied locally".
    const localBranch = gated ? TRIAGE_BRANCH : gitRunner.mainBranch;
    for (const s of staged) {
      results[s.task.id] = {
        succeeded: true,
        doneMarker: gated
          ? `committed locally to ${TRIAGE_BRANCH} (no remote) in ${projectName} -- not on main until merged`
          : `applied to local main (no remote) in ${projectName} -- origin not configured`,
      };
      recordApplyOutcome(s.task, brainDumpPath, gated
        ? `Committed locally to ${TRIAGE_BRANCH} in ${projectName} (no origin remote), not on main -- Task: ${s.task.id}`
        : `Applied locally in ${projectName} (no origin remote) -- Task: ${s.task.id}`);
    }
    return { results, committed: true, pushed: false, branch: localBranch, localOnly: true };
  }

  if (gated) {
    try {
      gitRunner.push(TRIAGE_BRANCH);
    } catch (pushErr) {
      // 2026-09-24: an ordinary non-fast-forward rejection (origin moved between this run's
      // fetch and its own push -- e.g. a different apply tick landed first) used to leave
      // this commit orphaned for prepareStackedBranch's NEXT call to find as genuine
      // two-sided divergence and refuse to touch until a human reconciled it by hand
      // (confirmed live twice in two days: 2026-09-23, then four more times on 2026-09-24).
      // Retry once via fetch+rebase+push -- these are simple appends to different lines of
      // the same candidate doc, not real code, so a clean rebase is the common case -- before
      // falling back to the old "kept local, not rolled back" outcome.
      const recovered = gitRunner.retryPushAfterRebase(TRIAGE_BRANCH);
      if (!recovered) {
        // Same rationale as the ungated path: the commit is real, reviewed work -- kept on the local
        // branch (prepareStackedBranch trusts a strictly-ahead local copy next tick), not rolled back.
        for (const s of staged) {
          results[s.task.id] = { succeeded: false, reason: `push of ${TRIAGE_BRANCH} failed after commit (kept local, not rolled back): ${pushErr.message}` };
        }
        return { results, committed: true, pushed: false, branch: TRIAGE_BRANCH };
      }
    }
    // (returning to main is the wrapper's job, on every exit)
    // NB: this wording must NOT match task-disposition.js's DIRECT_RE ("committed to main" /
    // "triage batch") or unmerged work would be reported as already shipped (applied-direct).
    for (const s of staged) {
      results[s.task.id] = { succeeded: true, doneMarker: `queued on ${TRIAGE_BRANCH} (${staged.length} update(s)) -- awaiting a human merge; nothing pushed to ${gitRunner.mainBranch}` };
      recordApplyOutcome(s.task, brainDumpPath, `Queued on ${TRIAGE_BRANCH}, awaiting merge -- Task: ${s.task.id}`);
    }
    return { results, committed: true, pushed: true, branch: TRIAGE_BRANCH };
  }

  try {
    gitRunner.pushMain();
  } catch (pushErr) {
    // Same rationale as applyTask's commitsDirectlyToMain push-failure handling: the
    // commit is real, already-reviewed work; discarding it here recreates the data-loss
    // this whole path exists to prevent. It stays local and rides out with the next push.
    for (const s of staged) {
      results[s.task.id] = { succeeded: false, reason: `triage batch push to main failed after commit (kept local, not rolled back): ${pushErr.message}` };
    }
    return { results, committed: true, pushed: false };
  }

  for (const s of staged) {
    results[s.task.id] = { succeeded: true, doneMarker: `committed to ${gitRunner.mainBranch} in a ${staged.length}-task triage batch` };
    recordApplyOutcome(s.task, brainDumpPath, `Applied in a triage batch -- Task: ${s.task.id}`);
  }
  return { results, committed: true, pushed: true, branch: gitRunner.mainBranch };
}

function mainPartition() {
  const direct = [];
  const other = [];
  for (const p of process.argv.slice(3)) {
    try {
      const t = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (isDirectToMainEligible(t).eligible) direct.push(p); else other.push(p);
    } catch (err) {
      process.stderr.write(`mainPartition: "${p}" defaulting to other: ${err.message}\n`);
      other.push(p);
    }
  }
  process.stdout.write(JSON.stringify({ direct, other }));
}

module.exports = { applyDirectToMainBatch, mainPartition };
