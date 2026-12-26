'use strict';

// Apply-retry-requeue: a task that reached queue/blocked/ via blockedStage==='apply' (a
// git-apply failure, NOT a review rejection -- see recordApplyOutcome's own comment on
// why apply failures are deliberately stamped with their own blockedStage rather than
// leaving a leftover 'review' one) gets one more fresh redraft attempt, capped at
// MAX_APPLY_RETRIES. Mirrors reject-retry-check.js's exact shape for a review rejection,
// just scanning a different blockedStage.
//
// 2026-08-24 (pipeline hardening): caught live -- a real task's diff conflicted with an
// unrelated sibling task's own change that landed on the SAME file between this draft's
// worktree being cut and apply actually running. apply-adhoc-diff.js now retries with
// `git apply --3way` before giving up (a real content-based merge resolves most of this
// class of conflict automatically), but a genuine conflict -- the SAME line actually
// edited two different ways -- can still fail both attempts. Before this existed, EVERY
// apply-failed task landed in queue/blocked/ requiring a human to manually diagnose "is
// this a stale patch (just redraft) or a genuine problem (needs a real decision)" and
// requeue by hand -- exactly what happened live to the hardware-tab task this session.
// A stale patch's underlying INTENT is still valid; the fix is "draft again against
// current code," not "wait for a human" -- reject-retry-check.js already established
// this exact reasoning for review rejections, this is the same idea for the apply stage.
//
// Unlike a review rejection (blind retry with no new information beyond
// priorRejectionFeedback), a fresh draft here gets a REAL do-over: local-worker.sh's
// normal claim path cuts a brand-new worktree from CURRENT origin/mainBranch and runs a
// full fresh plan/implement pass, producing a new rawDiff against current code -- not a
// literal retry of the same stale diff. Moving the task back to pending/ (unstripped,
// same as reject-retry-check.js) is enough to trigger this; nothing here needs to touch
// rawDiff/planResponse/implementResponse itself.
//
// CLI: node apply-retry-check.js
// Writes ONE line of JSON summary to stdout: { checked, requeued, exhausted, errors }

const fs = require('fs');
const path = require('path');
const { healGeneratedDirt } = require('./lib/apply-clone-dirt.js');
const { getConfig } = require('./config.js');
const { recordOutcome: defaultRecordModelOutcome } = require('./model-stats-client.js');
const { appendHistoryEvent } = require('./task-history.js');
const { fileGhostDebt } = require('./ghost-debt.js');
const { decideFindingResolved } = require('./premise-recheck-decision.js');
const { alreadyEscalatedSinceLastReadmission } = require('./reject-retry-check.js');
const { classifyPatchFailure } = require('./patch-failure-classifier.js');
const { clearRepoApplyHold, getRepoApplyHold } = require('./lib/repo-apply-hold.js');

const MAX_APPLY_RETRIES = 2;

// Pure retry decision for an apply-stage failure. Reads ONLY its two arguments, never a task object.
//   'skip'    -- blockedStage is not 'apply'; this check does not own the record.
//   'exhaust' -- blockedStage is 'apply' and applyRetryCount has reached MAX_APPLY_RETRIES.
//   'requeue' -- blockedStage is 'apply' and redraft attempts remain.
// Edge case: a non-numeric applyRetryCount (undefined, NaN) makes `>=` false, so this returns
// 'requeue'. That is the literal rule, and it is safe only because the real caller always passes
// Number(task.applyRetryCount) || 0 (see applyRetryCheck), so the count is always a number there.
function decideApplyRetry({ blockedStage, applyRetryCount }) {
  if (blockedStage !== 'apply') return 'skip';
  if (applyRetryCount >= MAX_APPLY_RETRIES) return 'exhaust';
  return 'requeue';
}

function isApplyFailure(task) {
  // The count is irrelevant to the boolean: 'exhaust' and 'requeue' both mean an apply failure.
  return decideApplyRetry({ blockedStage: task.blockedStage, applyRetryCount: 0 }) !== 'skip';
}

// 2026-09-17 (decompose_design_question AC-60/AC-61, "apply-failed on diverged master,
// yet the pipeline auto-requeued and re-drafted the *same* fix 3-4 times before a human
// fixed the branch"): git-runner.js's resetToMain()/prepareStackedBranch() both throw
// this exact shape when local <mainBranch> and origin/<mainBranch> have each moved ahead
// independently -- a git-STATE problem (something outside this task changed the branch
// history), never a content/draft-quality one. The blind requeue-and-redraft loop below
// treats every apply failure identically, so it burns MAX_APPLY_RETRIES full draft->
// review cycles reproducing the IDENTICAL diverged-history failure every time (a fresh
// diff drafted against the same still-diverged branch can never apply either) before
// finally giving up -- pure waste, and worse, it silently eats the actual signal (a
// human needs to reconcile the branch) inside two generic "requeued"/"exhausted" events
// instead of surfacing it. Checked BEFORE the retry-count logic, same "a non-retryable
// classification means retrying would reproduce the exact same failure" discipline
// reject-retry-check.js's own classifyBlockedTask short-circuit already uses.
const GIT_DIVERGED_RE = /have diverged \(each has commit\(s\) the other lacks\) -- needs a human to reconcile/i;
function isDivergedHistoryFailure(task) {
  // Check for the structured DivergedMainError data first (if the git-runner subtask
  // serialized the error with its fields), then fall back to the regex for backward
  // compatibility or errors that don't carry the structured data.
  if (isApplyFailure(task) && task.divergedMainError) return true;
  return isApplyFailure(task) && GIT_DIVERGED_RE.test(String(task.blockedReason || ''));
}

// 2026-09-18 (observability-fix-ac-169): apply-group-b.js's own "find string not found in
// <file>" -- the edit's find string no longer matches the file. For a scanner-derived
// candidate that very often means the flagged code was since FIXED by unrelated work, and
// every redraft just re-anchors on the same stale candidate. See decideFindingResolved.
const FIND_NOT_FOUND_RE = /find string not found in /i;
function isFindStringMiss(task) {
  return isApplyFailure(task) && FIND_NOT_FOUND_RE.test(String(task.blockedReason || ''));
}

// A record that already carries an approved review: localVerdict 'approved' with two real votes (localVotes shape assumed, see the
// review writer before relying on it further). Such a record's draft is good; only the apply step failed.
function isApprovedRecord(task) {
  return task.localVerdict === 'approved' && Array.isArray(task.localVotes) && task.localVotes.length >= 2;
}

// Transient network failure during apply (e.g. a DNS blip). Redrafting cannot fix this, so an approved record is re-applied, not redrafted.
const NETWORK_APPLY_RE = /could not resolve host|temporary failure in name resolution|connection (timed out|refused|reset)|network is unreachable|cannot lock ref|unable to create '[^']*\.lock'/i;
function isNetworkApplyFailure(task) {
  return isApplyFailure(task) && NETWORK_APPLY_RE.test(String(task.blockedReason || ''));
}
const APPLY_NETWORK_MAX_RELEASES = 4;

// 2026-09-23 (change_review backlog incident): a dirty apply clone aborts `git checkout -B` / `git rebase`
// ("Your local changes to the following files would be overwritten", "cannot rebase: You have unstaged
// changes", or git-runner.js's own assertCleanTree "apply clone is dirty"). That is INFRASTRUCTURE -- the
// draft was fine, the review approved it. Treating it like a draft failure requeued ~266 tasks for a full
// redraft + re-review each (and pushed some to the retry cap, i.e. toward a human), only to fail the same way.
// Such a task is held untouched (no retry burned) while the clone is dirty, then released straight back to
// approved/ to RE-APPLY its already-approved result, no model call spent.
// 2026-09-28: also matches git's "is outside repository at" error -- a candidate-doc
// path resolved against the WRONG repo root (e.g. the live checkout instead of the
// dedicated apply clone) so `git add <absolute-path>` fails immediately, before any
// content is even staged. Root-caused live: a functionLengthCandidatesPath bug hardcoded
// repoRoot instead of applyRepoRoot (fixed 2026-09-26, hygiene PR #50) hit 20+
// function_length_review tasks the same day, but this regex didn't recognize the error
// text, so every one burned a real applyRetryCount slot on a purely mechanical
// path-config mismatch that had nothing to do with the draft's content -- the exact same
// "treating infrastructure like a draft failure" mistake this whole check exists to
// prevent for the three shapes above. Same fix shape, one more real shape covered.
// 2026-12-05: also matches git's "error: pathspec '...' did not match any file(s) known to git" -- a candidate-doc
// path resolved against the wrong root, so git cannot find the path it was given. Like the "is outside repository" shape above,
// this is a path-config mismatch, not a draft-content problem, so it is held for an infra fix instead of burning a redraft retry.
const { releaseDirtyCloneBlocks } = require('./dirty-clone-release.js');
const INFRA_APPLY_RE = /apply clone is dirty|local changes to the following files would be overwritten|cannot rebase: you have unstaged changes|is outside repository at|did not match any file/i;
// 2026-09-26: a git subprocess hitting git-runner.js's 60s cap ("spawnSync git ETIMEDOUT", or its annotated form "git <cmd> timed out
// after <n>ms") is also infrastructure -- the apply clone sits on the same rotational disk as the model files (IO pressure avg300 ~13%),
// and 23 such timeouts across 3 days hit already-approved drafts (arch_discovery community-12 burned all 2 apply retries on it and was
// escalated as a 'design-decision'). Same treatment as a dirty clone: re-apply the approved result, no redraft. Unlike a dirty clone this
// can recur every time, so it is bounded: after APPLY_TIMEOUT_MAX_RELEASES releases it is left in a retryable state (NOT needs-clarification)
// with the fetch timeout recorded as its reason, so the watchdog picks it up again automatically once git connectivity returns. The redraft
// counter is never touched for this failure class -- redrafting cannot fix a network timeout, and burning retries on it masks the real cause.
// 2026-11-17: a short GitHub DNS outage ('fatal: unable to access ...: Could not resolve host: github.com', about 3 minutes) blocked an approved apply and
// answered the merge route with an unexplained 500; nothing retried it until apply-retry-check was run by hand. The same four git network messages
// below are the same class as a timeout (the connection, not the draft, failed), so they take this same bounded no-redraft release path.
const GIT_TIMEOUT_RE = /spawnSync git ETIMEDOUT|\bgit [\w-]+[^\n]{0,80} timed out after \d+ms|Could not resolve host|Temporary failure in name resolution|Connection timed out|Connection refused/i;
const APPLY_TIMEOUT_MAX_RELEASES = 4;
function isGitTimeoutApplyFailure(task) {
  return isApplyFailure(task) && GIT_TIMEOUT_RE.test(String(task.blockedReason || ''))
    && (Number(task.applyTimeoutReleases) || 0) < APPLY_TIMEOUT_MAX_RELEASES;
}
// Same classification but WITHOUT the release-count gate -- used after the infra short-circuit to
// catch timeouts that have exceeded max releases and must be left in a retryable state (not
// escalated to needs-clarification, not redrafted). A timeout is a timeout regardless of how many
// times we've tried to re-apply; the underlying cause (network/git) is unchanged.
function isGitTimeoutFailure(task) {
  return isApplyFailure(task) && GIT_TIMEOUT_RE.test(String(task.blockedReason || ''));
}
function isInfraApplyFailure(task) {
  return isApplyFailure(task) && (INFRA_APPLY_RE.test(String(task.blockedReason || '')) || isGitTimeoutApplyFailure(task));
}

// True when the apply clone has no uncommitted tracked changes (the exact condition checkout/rebase need).
// Any error reading it counts as NOT clean: releasing into a broken clone would just re-fail.
function defaultIsApplyCloneClean() {
  try {
    const { applyRepoRoot } = getConfig();
    const run = (args) => require('child_process').execFileSync('git', args, { cwd: applyRepoRoot, encoding: 'utf8', stdio: 'pipe', timeout: 30_000 });
    // Restore compiled-cache dirt first (lib/apply-clone-dirt.js); with the heal switch at dry-run/off this changes nothing and the count below is as before.
    healGeneratedDirt(run);
    return run(['status', '--porcelain', '--untracked-files=no']).trim() === '';
  } catch {
    return false;
  }
}

function buildExhaustedApplyQuestion(task) {
  const classification = task.applyRetryClassification;
  const classificationNote = classification
    ? `Classification: ${classification.classification} -- ${classification.detail}`
    : '';

  return [
    `An apply failure survived ${MAX_APPLY_RETRIES} automatic redraft attempts: ${String(task.blockedReason || '(no reason recorded)')}`,
    classificationNote,
    isFindStringMiss(task)
      ? 'The draft\'s edit could not be matched against the real file. Common cause: the '
        + 'candidate\'s citation is stale -- something else may have already changed or fixed '
        + 'that code, and a deterministic re-scan could not confirm it either way. Check the '
        + 'real file: if the issue is already fixed, Archive this task; if the citation is '
        + 'merely stale, correct it and requeue.'
      : classification?.classification === 'conflicting_edit'
        ? `Another task changed the lines this patch was editing. Check which task made the conflicting change (look at recent commits to ${classification.detail.split(' ')[3] || 'the file'}), then either requeue after reconciling or Archive if the conflict is already resolved.`
        : 'A fresh draft against current code kept failing to apply. Check whether another task '
        + 'changed the same lines, and either requeue after reconciling or Archive it.',
  ].join('\n');
}

// Lands a task whose site is verifiably resolved exactly the way review-task.js lands a
// confirmed FALSE POSITIVE refusal (decidePremiseRecheckOutcome): the stale edit is replaced
// by the documented "FALSE POSITIVE -- <why>" line (leaving it would just fail to apply
// again) and the task moves to approved/, where apply records it as a normal dismissal.
function landAsResolvedFalsePositive(task, name, filePath, approvedDir) {
  const why = 'the candidate\'s own code site no longer matches, and the source\'s deterministic scanner rules find nothing flagged at it in the current file';
  task.implementResponse = `FALSE POSITIVE -- ${why}`;
  task.reviewedAt = new Date().toISOString();
  task.reviewProvider = 'deterministic-apply-site-resolved';
  task.localVerdict = `Auto-approved: apply failed with "${String(task.blockedReason || '').slice(0, 120)}", and a deterministic re-scan (${why}) confirms the finding is already resolved -- verified, not a judgment call (no model call spent).`;
  delete task.blockedReason;
  delete task.blockedStage;
  appendHistoryEvent(task, 'approved', 'apply-retry-check: deterministic-apply-site-resolved -- find string not found, but the candidate site is clean in the current file');
  fs.mkdirSync(approvedDir, { recursive: true });
  fs.writeFileSync(path.join(approvedDir, name), JSON.stringify(task, null, 2));
  fs.unlinkSync(filePath);
}

function applyRetryCheck({ blockedDir, pendingDir, needsClarificationDir, approvedDir, pipelineDir, repoRoot, extraRoots, decideResolved = decideFindingResolved, recordModelOutcome = defaultRecordModelOutcome, isApplyCloneClean = defaultIsApplyCloneClean }) {
  const summary = { checked: 0, requeued: 0, exhausted: 0, resolved: 0, released: 0, held: 0, errors: 0, errorDetails: [] };
  const approvedDirResolved = approvedDir || (pipelineDir ? path.join(pipelineDir, 'queue', 'approved') : null);
  let names = [];
  try {
    names = fs.readdirSync(blockedDir).filter((f) => f.endsWith('.json'));
  } catch (e) {
    return summary; // blocked/ doesn't exist yet -- nothing to check.
  }

  for (const name of names) {
    const filePath = path.join(blockedDir, name);
    // Tracks the operation actually in flight when the catch below fires, so
    // errorDetails' step reflects reality instead of always reading "write" for a
    // failure that happened during read/parse/record -- see this variable's own
    // reassignments just ahead of each real operation it names.
    let step = 'read';
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      if (!raw) continue;
      step = 'parse';
      const task = JSON.parse(raw);
      summary.checked++;

      // Only a genuine apply-stage failure is eligible -- never a review rejection that
      // happens to still carry stale fields, same "only act on the specific stage this
      // check owns" reasoning reject-retry-check.js's own isReviewRejection() guard uses.
      if (!isApplyFailure(task)) continue;

      // Infra short-circuit -- see isInfraApplyFailure's own header. Before the retry-count logic and regardless of
      // applyRetryCount: the failure says nothing about this task, so it neither burns a retry nor gets redrafted.
      if (isInfraApplyFailure(task)) {
        if (approvedDirResolved && isApplyCloneClean()) {
    // Repo-level apply hold (set by apply-task.js on unattributable dirt): cleared only here,
    // once the apply clone is verifiably clean on a subsequent apply attempt. No timers.
    const holdRepo = getConfig().applyRepoRoot;
    if (holdRepo && getRepoApplyHold(holdRepo)) clearRepoApplyHold(holdRepo);
          releaseDirtyCloneBlocks(repoRoot || getConfig().repoRoot, {
            listBlocked: () => names.filter((n) => n !== name).flatMap((n) => { try { return [JSON.parse(fs.readFileSync(path.join(blockedDir, n), 'utf8'))]; } catch { return []; } }),
            saveRecord: (rec) => {
              fs.mkdirSync(approvedDirResolved, { recursive: true });
              fs.writeFileSync(path.join(approvedDirResolved, `${rec.id}.json`), JSON.stringify(rec, null, 2));
              fs.unlinkSync(path.join(blockedDir, `${rec.id}.json`));
            },
          });
          step = 'record';
          if (isGitTimeoutApplyFailure(task)) task.applyTimeoutReleases = (Number(task.applyTimeoutReleases) || 0) + 1;
          delete task.blockedReason;
          delete task.blockedStage;
          task.status = 'approved';
          appendHistoryEvent(task, 'approved', 'apply-retry-check: apply-clone infrastructure failure cleared -- re-applying the already-approved result, no redraft');
          step = 'write';
          fs.mkdirSync(approvedDirResolved, { recursive: true });
          fs.writeFileSync(path.join(approvedDirResolved, name), JSON.stringify(task, null, 2));
          step = 'unlink';
          fs.unlinkSync(filePath);
          summary.released++;
        } else {
          const alreadyHeld = Array.isArray(task.history) && task.history.some((h) => h && h.stage === 'infra-held');
          if (!alreadyHeld) {
            step = 'record';
            appendHistoryEvent(task, 'infra-held', 'apply-clone infrastructure failure -- held (no retry burned) until the apply clone is clean');
            step = 'write';
            fs.writeFileSync(filePath, JSON.stringify(task, null, 2));
          }
          summary.held++;
        }
        continue;
      }

      // Exhausted git-timeout short-circuit -- see isGitTimeoutFailure's own header.
      // After APPLY_TIMEOUT_MAX_RELEASES releases back to approved/, the fetch is still
      // failing. This is a TRANSIENT INFRASTRUCTURE ERROR, not a draft/content problem:
      // redrafting cannot fix a network timeout, and escalating to a human for "clarification"
      // on a fetch timeout is exactly what the stalled-task worker was complaining about
      // (4 deadcode tasks parked in needs-clarification for a cause they cannot usefully
      // resolve). Leave the task in blocked/ (the watchdog picks it up again on the next
      // tick) with a recorded reason that names the fetch timeout, so it resumes
      // automatically once git connectivity returns. The redraft counter is untouched.
      if (isGitTimeoutFailure(task)) {
        const alreadyMarked = Array.isArray(task.history) && task.history.some((h) => h && h.stage === 'git-timeout-exhausted');
        if (!alreadyMarked) {
          step = 'record';
          appendHistoryEvent(task, 'git-timeout-exhausted',
            `Git fetch timed out after ${APPLY_TIMEOUT_MAX_RELEASES} automatic re-apply attempts (no redraft burned -- a timeout cannot be fixed by redrafting): ${String(task.blockedReason || '')}`);
          step = 'write';
          fs.writeFileSync(filePath, JSON.stringify(task, null, 2));
        }
        // Do NOT escalate to needs-clarification, do NOT burn a redraft, do NOT move
        // the task -- the watchdog will re-pick it up and the next tick may succeed.
        summary.held++;
        continue;
      }

      // Diverged-history failure -- see isDivergedHistoryFailure's own header.
      // Regardless of retryCount: retrying reproduces the identical git-state failure,
      // structurally, not stochastically, so there is no reason to wait for the cap.
      // A DivergedMainError yields a blocked state that carries its reason and divergent
      // commit list (localOnly/remoteOnly), not needs-clarification -- a human must
      // reconcile the branch, and the structured data lets them do so without re-reading
      // the error logs. The task stays in blocked/ with the error metadata preserved.
      if (isDivergedHistoryFailure(task)) {
        // Preserve the diverged-state metadata on the task record so a human (or the
        // watchdog) can act on it without re-parsing the error message.
        if (!task.divergedMainError) {
          task.divergedMainError = {
            reason: task.blockedReason || '',
            localOnly: [],
            remoteOnly: [],
          };
        }
        step = 'record';
        appendHistoryEvent(task, 'blocked', 'diverged main detected -- keeping in blocked with diverged-state metadata, not needs-clarification');
        if (pipelineDir) fileGhostDebt({ task, reasonText: task.blockedReason, site: 'apply-retry-check:diverged-history', pipelineDir });
        step = 'write';
        fs.writeFileSync(filePath, JSON.stringify(task, null, 2));
        summary.held++;
        continue;
      }

      // Checked before the retry-count logic, regardless of retryCount: a resolved finding
      // needs no further redraft, and a task ALREADY at the cap (the AC-169 state) is
      // exactly the one that would otherwise never be looked at again.
      if (isFindStringMiss(task) && approvedDirResolved) {
        step = 'resolve';
        const resolved = decideResolved(task, { repoRoot, extraRoots });
        if (resolved) {
          landAsResolvedFalsePositive(task, name, filePath, approvedDirResolved);
          summary.resolved++;
          continue;
        }
      }

      // Patch-failure classification: distinguish stale context (redraft will fix) from
      // conflicting edit (escalate with the conflict named) from malformed hunk (regenerate).
      // This prevents the "same kind of failure every retry" loop the stalled-task worker
      // was complaining about. The classifier reads current file state, so it can tell
      // "the code moved" (stale) from "the code was replaced" (conflict) -- git apply's
      // own error messages are ambiguous between the two.
      if (!isInfraApplyFailure(task) && !isGitTimeoutFailure(task) && !isDivergedHistoryFailure(task)) {
        try {
          const classification = classifyPatchFailure({
            rawDiff: task.rawDiff || '',
            blockedReason: task.blockedReason || '',
            repoRoot: repoRoot || getConfig().repoRoot,
          });

          // Conflicting edit: escalate immediately, don't burn a retry on something
          // that structurally cannot apply (another task changed the same lines).
          if (classification.classification === 'conflicting_edit') {
            if (needsClarificationDir && !alreadyEscalatedSinceLastReadmission(task)) {
              step = 'record';
              task.needsClarification = {
                reason: 'conflicting-edit',
                openQuestions: [
                  `Apply failed because another task changed the lines this patch was editing: ${classification.detail}`,
                  `The patch's context lines no longer exist at the expected location. Check which task made the conflicting change (look at recent commits to ${classification.detail.split(' ')[3] || 'the file'}), then either requeue after reconciling or Archive if the conflict is already resolved.`,
                ],
              };
              appendHistoryEvent(task, 'needs-clarification', `escalated: conflicting edit (${classification.detail})`);
              if (pipelineDir) fileGhostDebt({ task, reasonText: task.blockedReason, site: 'apply-retry-check:conflicting-edit', pipelineDir });
              step = 'write';
              fs.mkdirSync(needsClarificationDir, { recursive: true });
              fs.writeFileSync(path.join(needsClarificationDir, name), JSON.stringify(task, null, 2));
              step = 'unlink';
              fs.unlinkSync(filePath);
              summary.exhausted++;
              continue;
            }
          }

          // Stale context or malformed hunk: add a note to the task so the redraft
          // knows what to look for. The retry mechanism will pick this up.
          if (classification.classification === 'stale_context') {
            task.applyRetryNote = `stale context: ${classification.detail} -- redraft against current code`;
          } else if (classification.classification === 'malformed_hunk') {
            task.applyRetryNote = `malformed hunk: ${classification.detail} -- regenerate the edit`;
          } else if (classification.classification === 'missing_file') {
            // Missing file: do NOT retry (a deleted file won't reappear), escalate with
            // the missing path named clearly so a human can decide whether to archive or
            // re-draft with a different target. This prevents the stalled-task worker's
            // "patch does not apply" bucket from catching tasks that are genuinely
            // editing a file that no longer exists.
            if (needsClarificationDir && !alreadyEscalatedSinceLastReadmission(task)) {
              step = 'record';
              task.needsClarification = {
                reason: 'missing-file',
                openQuestions: [
                  `Apply failed because the patch references a file that does not exist in the repo: ${classification.detail}`,
                  `The file "${classification.detail.match(/does not exist in the repo: (.+)$/)?.[1] || 'unknown'}" is missing. Confirm whether it was deleted (archive this task) or whether the task should target a different file (requeue with corrected scope).`,
                ],
              };
              appendHistoryEvent(task, 'needs-clarification', `escalated: missing file (${classification.detail})`);
              if (pipelineDir) fileGhostDebt({ task, reasonText: task.blockedReason, site: 'apply-retry-check:missing-file', pipelineDir });
              step = 'write';
              fs.mkdirSync(needsClarificationDir, { recursive: true });
              fs.writeFileSync(path.join(needsClarificationDir, name), JSON.stringify(task, null, 2));
              step = 'unlink';
              fs.unlinkSync(filePath);
              summary.exhausted++;
              continue;
            }
          }
        } catch (classifyErr) {
          // Classification is best-effort; a failure here should not block the retry.
          console.warn('[apply-retry-check] patch classification failed:', classifyErr.message);
        }
      }

      // Skip retry for missing_file -- a deleted file won't reappear, and retrying
      // only burns a redraft cycle on a task that structurally cannot apply. The
      // classification block above already escalated missing_file to needs-clarification
      // if it was detected; if we reach here, the classifier didn't detect it (e.g.
      // the file exists in the repo but not in the apply clone), so fall through to
      // the normal retry logic.
      // (No-op guard: the missing_file branch above uses `continue`, so we only reach
      // here if classification was not missing_file or the escalation was skipped.)

      // Approved record hit a transient network error at apply: re-apply the approved result (never redraft it). Bounded by its own counter,
      // which never touches applyRetryCount, so a long outage cannot burn the redraft budget.
      if (isApprovedRecord(task) && isNetworkApplyFailure(task) && approvedDirResolved) {
        if ((Number(task.applyNetworkReleases) || 0) < APPLY_NETWORK_MAX_RELEASES) {
          const reason = String(task.blockedReason || '').slice(0, 200);
          task.applyNetworkReleases = (Number(task.applyNetworkReleases) || 0) + 1;
          delete task.blockedReason;
          task.status = 'approved';
          appendHistoryEvent(task, 'approved', `apply retried after ${reason}`);
          fs.mkdirSync(approvedDirResolved, { recursive: true });
          fs.writeFileSync(path.join(approvedDirResolved, name), JSON.stringify(task, null, 2));
          fs.unlinkSync(filePath);
          summary.released++;
        } else {
          summary.held++;
        }
        continue;
      }

      const retryCount = Number(task.applyRetryCount) || 0;
      if (retryCount >= MAX_APPLY_RETRIES) {
        const alreadyStamped = Array.isArray(task.history) && task.history.some((h) => h.stage === 'exhausted');
        // Exhaustion used to be a permanent dead end -- stamp 'exhausted' and stay in
        // blocked/ forever, nothing ever reading it back out (reject-retry-check.js closed
        // the same gap for review rejections 2026-09-17/18). Escalate to a human instead.
        // Deliberately NOT gated on alreadyStamped: tasks stamped on an earlier tick (before
        // this existed) are exactly the ones stuck right now.
        if (needsClarificationDir && !alreadyEscalatedSinceLastReadmission(task)) {
          step = 'record';
          task.needsClarification = { reason: 'apply-failed', openQuestions: buildExhaustedApplyQuestion(task) };
          if (!alreadyStamped) appendHistoryEvent(task, 'exhausted', `${retryCount}/${MAX_APPLY_RETRIES} apply retries used`);
          appendHistoryEvent(task, 'needs-clarification', 'escalated to a human after exhausting apply retries');
          if (pipelineDir) fileGhostDebt({ task, reasonText: task.blockedReason, site: 'apply-retry-check:retry-cap-exhausted', pipelineDir });
          step = 'write';
          fs.mkdirSync(needsClarificationDir, { recursive: true });
          fs.writeFileSync(path.join(needsClarificationDir, name), JSON.stringify(task, null, 2));
          step = 'unlink';
          fs.unlinkSync(filePath);
          summary.exhausted++;
          continue;
        }
        // Same "stamp once, never re-fire" guard reject-retry-check.js uses -- without
        // it this branch would re-append an 'exhausted' history event on every single
        // watchdog tick for as long as the task sits here, unbounded.
        if (alreadyStamped) { summary.exhausted++; continue; }
        step = 'record';
        appendHistoryEvent(task, 'exhausted', `${retryCount}/${MAX_APPLY_RETRIES} apply retries used`);
        step = 'write';
        fs.writeFileSync(filePath, JSON.stringify(task, null, 2));
        summary.exhausted++;
        continue;
      }

      task.applyRetryCount = retryCount + 1;

      // Redraft after a real content/conflict failure: clear the approved draft's fields together so the redraft never mixes two authors' work.
      if (isApprovedRecord(task)) {
        const cleared = ['rawDiff', 'localVotes', 'acceptanceResults', 'planResponse', 'implementResponse'].filter((k) => task[k] !== undefined);
        for (const k of cleared) delete task[k];
        if (cleared.length) appendHistoryEvent(task, 'draft-fields-cleared', `redraft after apply failure: cleared ${cleared.join(', ')}`);
      }

      // A find-string miss redrafts with the REAL nearby lines (lib/find-recheck.js), not just "find string not found": the redraft that failed this way
      // (TaxHarvest AC-271) invented its `find`, and the bare reason gave it nothing to copy. Best-effort; a task with no parseable edit set is unchanged.
      if (isFindStringMiss(task)) {
        try {
          const fr = require('./lib/find-recheck.js');
          const parsed = require('./json-fence.js').parseJsonMaybeFenced(String(task.implementResponse || ''));
          const flags = parsed ? fr.simulateEdits(Array.isArray(parsed) ? parsed : [parsed], repoRoot) : [];
          if (flags.length) {
            const note = `Last attempt's edit set could not apply: ${fr.feedbackFor(flags)}`.slice(0, 900);
            const prior = Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : [];
            if (!prior.includes(note)) task.priorRejectionFeedback = [...prior, note];
          }
        } catch { /* best-effort: the bare blockedReason is still in history */ }
      }

      step = 'record';
      recordModelOutcome({ callId: task.abCallId, outcome: 'requeued', outcomeStage: 'apply-watchdog', outcomeReason: task.blockedReason || null });
      appendHistoryEvent(task, 'requeued', task.blockedReason || undefined);

      step = 'write';
      const newPath = path.join(pendingDir, name);
      fs.mkdirSync(pendingDir, { recursive: true });
      fs.writeFileSync(newPath, JSON.stringify(task, null, 2));
      step = 'unlink';
      fs.unlinkSync(filePath);
      summary.requeued++;
    } catch (e) {
      summary.errors++;
      const detail = { task: name, step, message: e.message, code: e.code ?? null };
      summary.errorDetails.push(detail);
      console.error(JSON.stringify(detail));
    }
  }

  return summary;
}

function main() {
  // Populate the source + deterministic-recheck registries (built-ins AND
  // AGENT_MANAGER_REGISTER_PATH plugins). This runs as its own one-shot `node` process from
  // queue-watcher.sh's watchdog with an EMPTY registry otherwise -- decideFindingResolved
  // would silently return false for every source and the whole resolve path would be inert
  // in production despite passing its unit tests (same gap reject-retry-check.js documents).
  require('./task-sources.js');
  try { require('./config.js').ensureRegistered(); } catch { /* best-effort */ }
  const { pipelineDir, repoRoot, grepAllowedDirs } = getConfig();
  const queueDir = path.join(pipelineDir, 'queue');
  const blockedDir = path.join(queueDir, 'blocked');
  const pendingDir = path.join(queueDir, 'pending');
  const needsClarificationDir = path.join(queueDir, 'needs-clarification');

  const summary = applyRetryCheck({ blockedDir, pendingDir, needsClarificationDir, pipelineDir, repoRoot, extraRoots: grepAllowedDirs });
  process.stdout.write(JSON.stringify(summary));
}

module.exports = { applyRetryCheck, decideApplyRetry, isDivergedHistoryFailure, isInfraApplyFailure, isGitTimeoutFailure, defaultIsApplyCloneClean };

if (require.main === module) {
  main();
}
