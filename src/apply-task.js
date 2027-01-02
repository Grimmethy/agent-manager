'use strict';

// Deterministic apply step: writes/edits/deletes the right file for an already-approved
// task (via apply-group-a.js / apply-group-b.js, or a source's own registered `apply`),
// then does the entire git branch/commit/push sequence itself via child_process -- no LLM
// involved in apply at all, ever.
//
// CLI: node apply-task.js <task.json>
// Writes ONE line of JSON to stdout:
//   { succeeded: true, branch: 'agent/<id>' }
//   { succeeded: true, doneMarker: '<path>' }
//   { succeeded: false, reason: '<message>' }

const fs = require('fs');
const { getHubApplyRouting } = require('./hub-apply-routing.js');
const { getApplyBranchPrep } = require('./apply-branch-prep-route.js');
const { getWikiContentApply } = require('./wiki-content-apply-route.js');
const { getDomainApply } = require('./domain-apply-route.js');
const path = require('path');
const { getConfig, ensureRegistered } = require('./config.js');
const { getRegisteredSource, resolveSourceName } = require('./task-source-registry.js');
const { applySecondBrainNote, applyProjectSearchFindings, applyDeepDiveFindings, applyBrainDumpSort, applyPathPrefetchResolve, closeBrainDumpEntryResolved, applyResearchTask, isEffectivelyEmptyResponse, applyArchDiscoveryCandidates } = require('./apply-group-a.js');
const { applyGroupB, batchContainsDeleteMode } = require('./apply-group-b.js');
const { createRealGitRunner } = require('./git-runner.js');
const { ungatedMainPushAllowed } = require('./lib/main-push-policy.js');
const { appendHistoryEvent } = require('./task-history.js');
const { liveRecordFor } = require('./task-live-record.js');
const { recordFirstBuildHead } = require('./first-build.js'), { announceReader } = require('./reader-announce.js');
const { isNoopApplyDetail } = require('./task-disposition.js');
const { newestReviewVerdict, CODE_DOMAINS } = require('./silent-noop.js');
const { writeTaskLogFile, taskComputeForLog } = require('./task-log-store.js');
const { requeueBlockedTasksForSignature } = require('./blocked-drain.js');
const { setRepoApplyHold, getRepoApplyHold } = require('./lib/repo-apply-hold.js');
const { isNonFastForward, pushFailureResult } = require('./apply-push-rejected.js');
const { checkDraftBeforeBuild } = require('./prebuild-criteria-check.js');

// Registers this package's 6 built-in sources FIRST (side effect of the require) -- the
// consumer's own registration file (ensureRegistered, below) calls updateTaskSource on
// some of these built-ins (e.g. attaching a custom `apply` to arch_discovery), which
// throws if the base entry isn't registered yet. Order matters.
require('./task-sources.js');
const { refuseUnreviewedStaged, quarantinePartialWrites } = require('./lib/apply-commit-guard.js');
const { coAuthorTrailer, usesGroupB, applyCandidateSplit, writeArtifact, runTaskResolvedHook, assertStageableFiles, emptyDigestSkip } = require('./lib/apply-core.js');
const { applyDirectToMainBatch, mainPartition } = require('./lib/apply-main-batch.js');

ensureRegistered();

// A source whose apply is a low-risk, additive-only append to a candidates-tracking doc
// (never real application code) declares `directToMain: true` on its registration and
// skips the throwaway agent/<id> branch + review + merge cycle entirely -- it commits
// straight to main. The candidate-generating hygiene sources (arch_discovery, arch_import,
// observability_review, performance_review) all set it; the code-writing follow-ups
// (arch_review, observability_fix, ...) do NOT -- they go through the normal branch flow.
//
// History: this was DIRECT_TO_MAIN_DOMAINS checked against task.domain, which every one of
// those sources stamps as "default" -- so it never matched, and the fast path was dead
// code from the day it was written (~311 throwaway branches created, 10 reviewed, 0 merged
// before 2026-08-21). Fixed to check task.source, then (ADR-0022 Stage A1) moved onto the
// registry as `directToMain`, and (Stage G) the source-name literal was dropped entirely.

// task.draftModel (stamped by local-draft.js/adhoc-agentic-draft.js at draft time, same
// "claude:<model>"-or-"<real ollama tag>" label model-provider.js's labelFor() and the
// Workers/Models tabs already use) says which backend actually drafted this change -- was
// previously ignored entirely, hardcoding every commit's Co-Authored-By to Ornith even
// when e.g. the adhoc agentic pass (Claude Code CLI, never Ornith) produced the diff.
// Falls back to Ornith for any task queued before draftModel existed, matching the old
// hardcoded behavior.
//
// FIXED 2026-08-20 (Grimmethy: "It's showing that ornith authored the script which
// implies that the program is inaccurately representing model used"): the non-Claude
// branch below used to discard draftModel entirely and always print the bare string
// "Ornith", even though labelFor() (model-provider.js) already returns the REAL local
// model tag (process.env.LOCAL_MODEL, e.g. "qwen3.8:27b-q4_K_M" -- not literally
// "ornith") for exactly this case. Every local-drafted commit in this pipeline's history
// was crediting a generic brand name instead of the actual model that did the work, while
// the Claude branch right above it was always specific ("Claude (sonnet)"). Confirmed
// live: dashboard-settings.json currently pins all three lanes to
// qwen3.8:27b-q4_K_M -- none of them are literally named "ornith" at all.
// 2026-08-26, root-caused live via arch-review-ac-4 -- see prompts.js's
// candidateSplitInstructions and local-draft.js's parseCandidateSplit for the full
// incident/design. A resolved `{"mode": "split"}` task has no diff to apply -- its
// implementResponse is candidate-write-up JSON, not Group-B create/edit/delete JSON, so
// it must be intercepted here BEFORE usesGroupB's own dispatch, which would otherwise
// hand it straight to applyGroupB's JSON.parse and fail with a confusing "invalid mode"
// error. Writes each sub-candidate back into the SAME candidates doc the original came
// from -- reusing applyArchDiscoveryCandidates (apply-group-a.js), the exact appender
// arch_discovery's own apply already uses -- via the resolved source's own
// candidatesPath()/candidateDocTitle (task-sources.js/maintenance/*.js registrations),
// never a hardcoded path here, so a new candidate-fulfillment source only needs to
// register those two fields to get split support for free.
// Throws rather than returning {succeeded:false} on either failure path below -- the
// caller's own try/catch around writeArtifact() (see its own comment) already does the
// right cleanup (abandon the throwaway branch, or reset main's working tree) for a
// thrown apply error, exactly the same treatment a Group B parse failure gets; returning
// a bare {succeeded:false} here instead would fall through to the untouched
// `filesToAdd = artifact.files || [artifact.file]` line with neither present, a worse
// and less diagnosable failure than the one this function is trying to report clearly.
/**
 * The actual apply logic, independent of the CLI/stdout wrapper below -- exported so tests
 * can call it directly with a fake git runner and a throwaway repoRoot/pipelineDir,
 * instead of exercising a real git repo or shelling out to a child process.
 * @param {object} task - The parsed task record.
 * @param {object} config
 * @param {string} config.repoRoot
 * @param {string} config.pipelineDir
 * @param {string} [config.secondBrainDir]
 * @param {string} [config.projectSearchIndexPath]
 * @param {string} [config.deepDiveAnalysisDir]
 * @param {string} [config.deepDiveCoveragePath]
 * @param {string} [config.brainDumpPath]
 * @param {object} [config.gitRunner] - Defaults to a real git runner against repoRoot.
 * @param {boolean} [config.skipPush] - "Implement" mode. No longer skips the push itself
 *   (see the git-branch-diff flow's own comment for why an unpushed branch is a
 *   durability risk, not just an inspection nicety) -- the branch/direct-to-main commit
 *   always gets pushed regardless. What this still controls: for the per-task-branch
 *   path, stays checked out on the branch (rather than returning to main) so the local
 *   working tree actually reflects the applied change for inspection.
 * @returns {{succeeded: boolean, branch?: string, pushed?: boolean, doneMarker?: string, reason?: string}}
 */
// Auto-closes the originating Brain Dump entry once an adhoc task is actually resolved
// (Brain Dump #67) -- productionizes the manual hand-editing step a human/Claude session
// had been doing after every real fix landed this way. Only fires for domain:'adhoc'
// (the agentic-implement path, adhoc-agentic-draft.js, is the only one that stamps
// task.rawDiff/task.adhocResolution) with a brainDumpEntryId ("Process now" stamps this;
// a raw queue-adhoc-task.js CLI task submitted with no brain-dump origin has none, and
// correctly has nothing to close here). Best-effort -- see closeBrainDumpEntryResolved's
// own header for why a missing/already-mutated entry is not an apply failure.
// Guards both staging sites below against the "git add [undefined]"
// pathspec failure: artifact.files absent AND artifact.file undefined yields
// [undefined] from `artifact.files || [artifact.file]`. Fails fast with the task
// id in the message instead of a cryptic git pathspec error.
// In-process in-flight guard: task ids currently being applied. A re-entrant call for the same task returns early.
const inFlight = new Set();
function applyTask(task, { repoRoot, pipelineDir, secondBrainDir, projectSearchIndexPath, deepDiveAnalysisDir, deepDiveCoveragePath, brainDumpPath, gitRunner = createRealGitRunner(repoRoot), skipPush = false }) {
  const key = task && task.id;
  if (inFlight.has(key)) return { succeeded: false, reason: 'apply already in flight for this task' };
  inFlight.add(key);
  try {
    // Pre-build criteria check: reject the build if the draft fails validation against
    // the plan's acceptance criteria and principles. Returns an array of {category, reason}
    // rejections; a non-empty array means the build should not proceed. Skips the check
    // if there's no plan to check against (defensive: a task without a plan should not
    // be blocked by this check).
    const planText = task && (task.planResponse || task.lastGoodPlan);
    if (planText) {
      const rejections = checkDraftBeforeBuild(
        { text: task && task.implementResponse || '' },
        { text: planText },
      );
      if (rejections.length > 0) {
        return { succeeded: false, reason: `Build rejected: ${rejections.map((r) => r.reason).join('; ')}` };
      }
    }
    // A branch committed by an earlier pass whose push failed ('applied locally, push pending'): push the kept branch again instead of redoing the apply.
    if (task && task.pushPending && task.pushPending.branch && gitRunner.branchExists(task.pushPending.branch)) {
      const kept = task.pushPending.branch;
      try {
        gitRunner.push(kept);
      } catch (pendingErr) {
        return pushFailureResult(kept, pendingErr, `push still failing for the kept branch ${kept}`);
      }
      recordFirstBuildHead(task, gitRunner.headSha?.(kept)); announceReader(task, kept, gitRunner.headSha?.(kept));
      return { succeeded: true, branch: kept, pushed: true };
    }
    // 2026-12-06: an adhoc record whose NEWEST review verdict is 'blocked' was refused by review and is never applied
    // (a review-blocked premium fix was applied as 'no diff' and moved to done/ ten seconds after the block). It goes
    // back to blocked/ with the review's own reason.
    if (task && CODE_DOMAINS.has(task.domain)) {
      // Resolve the live record for this task id. If the approved record exists, its verdicts are the source.
      // If liveRecordFor throws, log it and keep today's behaviour (the given record path).
      let verdictSource = task;
      try {
        const live = liveRecordFor(task.id, { queueRoot: path.join(pipelineDir, 'queue') });
        if (live && live.status === 'approved') {
          verdictSource = JSON.parse(fs.readFileSync(live.path, 'utf8'));
        }
      } catch (liveErr) {
        console.warn(`[apply-task] ${task.id}: live record lookup failed, using the given record: ${liveErr?.message ?? String(liveErr)}`);
      }
      const verdict = newestReviewVerdict(verdictSource);
      if (verdict && verdict.verdict === 'blocked') {
        return { succeeded: false, status: 'blocked', reason: `review blocked this draft, so it is not applied: ${verdict.detail}`.slice(0, 600) };
      }
    }
    if (task.domain === 'secondbrain') {
      const result = applySecondBrainNote({
        implementResponse: task.implementResponse,
        notePath: task.promptContext.notePath,
        secondBrainDir,
      });
      return { succeeded: true, doneMarker: result.marker };
    }

    // brain_dump_sort's targets (brainDumpPath + a note under secondBrainDir) are both
    // outside repoRoot, same non-git shape as the three domains above -- see
    // apply-group-a.js's applyBrainDumpSort.
    if (task.domain === 'brain_dump_sort') {
      const result = applyBrainDumpSort({
        implementResponse: task.implementResponse,
        task,
        brainDumpPath,
        secondBrainDir,
        pipelineDir,
      });
      // HUB0092 · 3/3 (guard, sibling 1/3's was abandoned): a stale sort result (the
      // entry was edited / re-captured after this task was drafted) arrives re-stated by
      // apply-group-a.js as {skipped:true, stale:true, success:false, reason} -- it is a
      // distinct NON-success, not a recoverable classification miss. Routing it through
      // the skipped branch below would phrase it as a done/success outcome and land the
      // task in done/ as if the entry's CURRENT text had been classified, when nothing was
      // applied. It is terminal for THIS pass (a fresh sort under a new id re-classifies
      // the current text), so it is non-success: succeeded:false. Mirrors apply-main-batch.js's
      // own stale guard (sibling 2/3) and apply-group-a.js's non-success stale shape.
      if (result && result.stale === true) {
        return { succeeded: false, stale: true, reason: result.reason || 'stale sort result -- entry changed after this task was drafted, nothing applied' };
      }
      if (result.skipped) {
        // A recoverable skip already bumped the entry's sortAttempt inside applyBrainDumpSort,
        // so nextBrainDumpSortTask regenerates it under a fresh id (…-a1) rather than the
        // entry being dead behind this task's own record in done/.
        return { succeeded: true, doneMarker: result.recoverable ? `sort not applied (retrying): ${result.reason}` : result.reason };
      }
      if (result.queuedTaskId) return { succeeded: true, doneMarker: `queued ${result.queuedTaskId}${result.queuedProject ? ` in ${result.queuedProject}` : ''} -> ${result.file}` };
      return { succeeded: true, doneMarker: `filed -> ${result.file}` };
    }

    // brain_dump_disposition closes an originating brain-dump entry once its downstream
    // work is resolved (HUB0119 · 3/4). Its target (brain-dump.json under brainDumpPath)
    // is outside repoRoot, same non-git shape as brain_dump_sort above. Reads the entry
    // id + evidence from task.decision (falling back to task.payload). A missing entryId
    // is a safe no-op -- there is genuinely nothing to close, so {skipped:true, reason}
    // rather than a failure. closeBrainDumpEntryResolved (apply-group-a-brain-dump.js)
    // already stamps entry.status 'actioned' + resolvedNote/resolvedAt on success and
    // returns {skipped:true, reason} for its own missing/unreadable-entry cases.
    if (task.domain === 'brain_dump_disposition') {
      const { entryId, evidenceText } = (task.decision || task.payload) || {};
      if (!entryId) {
        return { skipped: true, reason: 'brain_dump_disposition: missing entryId -- nothing to close' };
      }
      const result = closeBrainDumpEntryResolved({
        brainDumpPath,
        brainDumpEntryId: entryId,
        note: evidenceText,
      });
      if (result && result.skipped) {
        return { skipped: true, reason: result.reason };
      }
      return { succeeded: true, doneMarker: `closed brain-dump entry ${entryId}` };
    }

    // brain_dump_resolution_check records a verdict on ONE brain-dump entry (HUB0274-05). Same non-git shape as brain_dump_disposition: its target is
    // brain-dump.json under brainDumpPath, not a repo file. FLAG ONLY: it stamps entry.resolutionCheck (and entry.possiblyResolved for a validated yes)
    // and never changes status, suppressed or rawText. An entry that is gone or whose text changed since the task was drafted is a safe skip.
    if (task.domain === 'brain_dump_resolution_check') {
      const { parseVerdictResponse, recordResolutionVerdict } = require('./brain-dump-resolution-check.js');
      const { validateResolutionVerdict } = require('./validate-resolution.js');
      const { loadBrainDump } = require('./apply-group-a-brain-dump.js');
      const { writeJsonAtomicSync } = require('./atomic-write.js');
      const ctx = task.promptContext || {};
      const data = loadBrainDump(brainDumpPath);
      const entry = data.entries.find((e) => e && e.id === ctx.brainDumpEntryId);
      if (!entry) return { skipped: true, reason: `brain_dump_resolution_check: entry ${ctx.brainDumpEntryId} is gone -- nothing recorded` };
      if (entry.rawText !== ctx.rawText) return { skipped: true, reason: `brain_dump_resolution_check: entry ${entry.id} changed since this check was drafted -- nothing recorded` };
      const parsed = parseVerdictResponse(task.implementResponse);
      const checked = validateResolutionVerdict(parsed, parsed.evidence, ctx.evidencePack);
      recordResolutionVerdict({
        entries: data.entries, entryId: entry.id, verdict: checked.resolved, evidence: checked.evidence,
        masterSha: ctx.masterSha, citedShas: ctx.citedShas,
      });
      writeJsonAtomicSync(brainDumpPath, data);
      return { succeeded: true, doneMarker: `resolution check ${entry.id}: ${checked.resolved}` };
    }

    // project_search's target (UsefulProjectIndex/INDEX.md) lives OUTSIDE any project's
    // repo root by design (see ADR-0018) -- a non-git write, same shape as the secondbrain
    // path above, not the git-branch-diff flow below.
    if (task.domain === 'project_search') {
      const result = applyProjectSearchFindings({
        implementResponse: task.implementResponse,
        indexPath: projectSearchIndexPath,
      });
      if (result.skipped) return { succeeded: true, doneMarker: result.reason };
      return { succeeded: true, doneMarker: `${result.findingCount} finding(s) (${result.strongCount} strong) appended to ${result.file}` };
    }

    // deep_dive's target (UsefulProjectIndex/analysis/<project>.md) lives outside any
    // project's repo root too, same non-git shape as project_search above -- see ADR-0019.
    if (task.domain === 'deep_dive') {
      const result = applyDeepDiveFindings({
        implementResponse: task.implementResponse,
        task,
        analysisDir: deepDiveAnalysisDir,
        coveragePath: deepDiveCoveragePath,
      });
      if (result.skipped) return { succeeded: true, doneMarker: result.reason };
      return { succeeded: true, doneMarker: `${result.itemCount} action item(s) appended to ${result.file}` };
    }

    // path_prefetch_resolve's target (a held task JSON under pipelineDir/queue/
    // needs-clarification/) lives outside any project's repo root too, same non-git
    // shape as brain_dump_sort/project_search/deep_dive above -- see apply-group-a.js's
    // applyPathPrefetchResolve. Without this branch, the git-branch-diff flow below would
    // try to `git add`/commit an artifact shape (suggested/heldTaskId/paths) that was
    // never a {file}/{files} in the first place, on a domain with nothing to commit at all.
    if (task.domain === 'path_prefetch_resolve') {
      const result = applyPathPrefetchResolve({ implementResponse: task.implementResponse, task, pipelineDir });
      if (result.skipped) return { succeeded: true, doneMarker: result.reason };
      return { succeeded: true, doneMarker: `suggested ${result.paths.length} path(s) for ${result.heldTaskId} (confident: ${result.confident})` };
    }

    // Awaiting-confirm gate (usability/benefit investigation of TheAgent's per-action
    // approval idea, 2026-08-16): a Group B batch containing a `delete` gets ONE more
    // checkpoint before touching git or disk at all -- distinct from the reviewer's
    // whole-draft APPROVE/REJECT (review-task.js never distinguishes effect kind at all,
    // confirmed by reading its prompt-building code) and from the static, all-or-nothing
    // queue/.delete-mode-disabled kill switch (apply-group-b.js, global on/off with no
    // per-task record of who allowed what). TheAgent's own mechanism (an in-memory Map +
    // Promise blocking a live Express request, deny-by-default after a fixed 10-minute
    // window) doesn't port: nothing here is a long-lived process that COULD block on it --
    // every stage is a poll-and-exit daemon or a one-shot CLI call talking through
    // queue/<state>/ files. This is the filesystem-native equivalent instead: hold in
    // queue/awaiting-confirm/ (no fixed timeout -- matches how approved/blocked/needs-
    // clarification already just sit until a human acts, since this pipeline's real
    // observed review cadence is hours, not minutes) until the dashboard's confirm action
    // stamps deleteConfirmedAt and moves it back to queue/approved/ for a real re-run.
    // Only fires for tasks that would actually reach applyGroupB -- a source with its own
    // registered apply (arch_discovery, arch_import, unused_export) never touches Group B's
    // delete mode at all, so has nothing for this gate to check.
    if (usesGroupB(task) && !task.deleteConfirmedAt && batchContainsDeleteMode(task.implementResponse)) {
      return {
        succeeded: false,
        needsConfirmation: true,
        reason: 'this batch includes a delete -- held in queue/awaiting-confirm/ for human confirmation before touching git or disk',
      };
    }

    // REMOVED 2026-08-22 (Grimmethy: "I'd like to skip the confirm step. We already have
    // a manual step for merge to main. This extra step is unnecessary friction."): adhoc/
    // research_task/pipeline_self_audit/product_spec each used to hold here for an
    // explicit confirm click (adhocApplyConfirmedAt/researchApplyConfirmedAt/
    // pipelineSelfFixConfirmedAt/productSpecConfirmedAt) before a real diff could even
    // reach a pushed branch. That checkpoint's original purpose -- making sure a real
    // agentic-drafted change never lands with zero human awareness -- is still fully
    // covered downstream: nothing here merges to main on its own (git-branch-diff below
    // always stops at a pushed, unmerged agent/<id> branch; the actual merge is its own
    // separate, always-manual dashboard action, api_git_merge_branch). Holding a SECOND
    // gate in front of that first one was redundant, not additional safety -- every one
    // of these still needs the same human review at merge time regardless. The delete-
    // mode Group B gate just above this is UNCHANGED and deliberately not touched by this
    // removal: an irreversible delete is a different risk category than a revertable git
    // branch, and stays held for its own explicit confirm.
    // research's target (a note under secondBrainDir) is outside repoRoot and has nothing
    // to do with the tracked code repo's git state -- same non-git shape as secondbrain/
    // brain_dump_sort/project_search/path_prefetch_resolve above, intercepted here for the
    // same reason: the git-branch-diff flow below unconditionally fetches/resets/branches
    // the tracked repo for anything that reaches it, which would be actively wrong to run
    // for a task that never touches that repo at all.
    if (task.domain === 'research') {
      const result = applyResearchTask({ task, secondBrainDir });
      if (result.skipped) return { succeeded: true, doneMarker: result.reason };
      runTaskResolvedHook({ task, brainDumpPath, note: `Researched and filed to ${result.file} -- Task: ${task.id}` });
      return { succeeded: true, doneMarker: `research write-up filed to ${result.file}` };
    }

    // wiki_content's target is a separate WikiForge content-space repo entirely
    // (propertyforager-wiki, or any other space) -- never repoRoot, same non-git shape as
    // research/project_search/deep_dive above. Unlike those, the actual write logic is
    // plugin-owned (which repo, which page format), so this only calls the registered seam
    // (wiki-content-apply-route.js) -- it never parses or writes anything itself. Throws a
    // clear error if the wikiforge content-pipeline plugin hasn't registered one, same
    // "blocked for a human, naming the real fix" discipline as candidate-split-hub-route.js.
    if (task.domain === 'wiki_content') {
      const applyWikiContent = getWikiContentApply();
      if (!applyWikiContent) {
        throw new Error(`task ${task.id}: domain 'wiki_content' has no apply function registered -- load/register the wikiforge content-pipeline plugin (AGENT_MANAGER_REGISTER_PATH)`);
      }
      const result = applyWikiContent({ task });
      if (result.skipped) return { succeeded: true, doneMarker: result.reason };
      return { succeeded: true, doneMarker: `wiki content filed -> ${result.file}` };
    }

    // Any other plugin-owned non-git domain registers its apply through the generic seam
    // (domain-apply-route.js) instead of needing its own block here. Same reason as every
    // non-git domain above: falling through would run the git-branch-diff flow, which
    // fetches/resets/branches the tracked repo for a task that never touches it.
    const pluginDomainApply = getDomainApply(task.domain);
    if (pluginDomainApply) {
      const result = pluginDomainApply({ task }) || {};
      if (result.skipped) return { succeeded: true, doneMarker: result.reason };
      return { succeeded: true, doneMarker: result.doneMarker || `${task.domain} applied -> ${result.file}` };
    }

    // Non-secondbrain: git-branch-diff flow. Order matters -- fetch/reset/branch FIRST,
    // then write the artifact, so the change lands on the new branch, never on main.
    gitRunner.fetchMain();

    // commitsDirectlyToMain sources skip the branch entirely (branchName stays null) and
    // commit straight to main -- see the `directToMain` header comment above. Everything
    // else keeps the normal throwaway agent/<id> branch. Declared per source on its
    // registration, so an out-of-tree plugin's source opts in without editing this file.
    const registered = getRegisteredSource(resolveSourceName(task));
    // Ungated main pushes are off by default (lib/main-push-policy.js): a directToMain source then
    // takes the normal agent/<id> branch path below and waits for a human merge.
    const commitsDirectlyToMain = !!(registered && registered.directToMain === true) && ungatedMainPushAllowed();

    // Branch preparation (stacked file-decompose child vs. the ordinary agent/<id>
    // branch) is a swap point as of S5b of the hub-tasks extraction (2026-09-25) -- see
    // apply-branch-prep-route.js for the real logic (moved there verbatim as the default,
    // always-installed implementation; there is no "unregistered" state here).
    const { branchName, stacked, targetVersion } = getApplyBranchPrep().prepareApplyBranch(task, { gitRunner, commitsDirectlyToMain });
    // Store the version token on the task so downstream code (agentic draft flow) can
    // use it to verify the branch state hasn't changed between preparation and application.
    if (targetVersion) {
      task.applyBranchVersion = targetVersion;
    }

    // Abandon this apply's branch checkout on an early-return path. For a normal throwaway
    // agent/<id> branch that means delete it. For a STACKED decompose branch it does NOT:
    // the branch carries the prior steps' committed + pushed work, so we only step off it.
    const abandonBranch = () => {
      if (!branchName) return;
      try {
        gitRunner.checkoutMain();
        if (!stacked) gitRunner.deleteBranch(branchName);
      } catch (_) { /* best-effort cleanup */ }
    };

    if (branchName && !stacked) {
      // Defensive pre-cleanup (2026-08-25 -- same fix, same root cause, as adhoc-agentic-
      // draft.js's own scratch-worktree branch: confirmed live via apply-task-loop.log,
      // "fatal: a branch named 'agent/adhoc-add-a-hardware-tab-...' already exists" on
      // every single retry, forever). branchName is deterministic (task.id only) and
      // createBranch() below has no surrounding try/catch of its own -- if it throws
      // because a PRIOR interrupted apply attempt (a kill, a crash, a host reboot) left
      // this exact branch behind, the exception propagates straight out of applyTask()
      // with no cleanup at all, and every future retry for this same task fails
      // identically. We're guaranteed to already be on main here (resetToMain() above
      // just checked it out), so deleting any stale same-named branch is always safe --
      // it can only ever be THIS task's own abandoned leftover, never another task's.
      try { gitRunner.deleteBranch(branchName); } catch (_) { /* no stale branch */ }
      gitRunner.createBranch(branchName);
    }

    let artifact;
    try {
      artifact = writeArtifact(task, repoRoot, pipelineDir);
      artifact = emptyDigestSkip(task, artifact) || artifact;
    } catch (writeErr) {
      // checkoutMain + deleteBranch here only ever cleans up the git branch pointer -- it
      // does NOT touch uncommitted working-tree writes (an untracked file persists
      // regardless of branch; an edit just rides along as a dirty change). For a Group B
      // multi-item batch, writeErr.message already carries the outcome of THAT file's own
      // internal rollback of its already-applied items (see apply-group-b.js) by the time
      // it reaches here -- this block is not, and was never sufficient as, the only
      // guarantee against a partial multi-file write surviving a mid-batch failure.
      // A failed apply rolls its partial writes into a labelled stash first, so the next apply starts clean and nothing is deleted.
      quarantinePartialWrites({ gitRunner, task });
      if (branchName) {
        abandonBranch();
        // abandonBranch() only moves the branch pointer -- the partial write is still uncommitted in the working tree. Left there it
        // survives until some later apply happens to reset (2026-09-16: a failed arch_discovery apply left 3 candidates dirty in the
        // apply clone for ~8 days, and every reset's stash+pop kept reviving them). Clear it NOW: in a dedicated apply clone
        // resetToMain() quarantines it to a patch under .git/ (recoverable), never a silent discard.
        try { gitRunner.resetToMain(); } catch (_) { /* best-effort cleanup */ }
      } else {
        // No branch to abandon -- just discard whatever partial write landed on main's
        // own working tree so it can't ride along uncommitted into a later, unrelated apply.
        try { gitRunner.resetToMain(); } catch (_) { /* best-effort cleanup */ }
      }
      return { succeeded: false, reason: writeErr.message };
    }

    if (artifact && artifact.skipped) {
      // HUB0306 2/2 / HUB0308 1/2: a stacked hub child whose diff came back empty
      // must NOT be silently marked done, abandoned, or have its originating brain
      // dump entry closed — it needs a human to decide whether to drop the piece,
      // reschedule, or merge it away. Return a { succeeded:false, status:'needs-clarification' }
      // outcome so the downstream pipeline routes it to queue/awaiting-confirm/ with
      // a clear reason, same as any other human-gated hold. Plain (non-stacked)
      // empty-diff tasks that are not hub pieces are no-ops and keep the succeeded:true
      // behavior, EXCEPT an implemented or absent-resolution adhoc draft (see below).
      if (artifact.emptyDiff === true && task && task.stacked) {
        // HUB0308 1/2: stacked hub child with empty diff must NOT be silently
        // abandoned or closed — return a needs-clarification outcome so the
        // human decides whether to drop/reschedule/merge. Do NOT call
        // abandonBranch() or closeOriginatingBrainDumpEntry() here.
        return {
          succeeded: false,
          reason: 'empty diff on a stacked hub piece: nothing landed',
          status: 'needs-clarification',
        };
      }
      // An adhoc draft whose diff came back empty while claiming 'implemented' (or with no
      // resolution recorded) did not land anything. Hold it for a human instead of closing
      // its originating brain dump entry as done. 'no-changes-needed' is a genuine no-op and
      // falls through to the succeeded:true path below. Do NOT call abandonBranch() or
      // closeOriginatingBrainDumpEntry() here.
      if (artifact.emptyDiff === true && task && task.domain === 'adhoc' && task.adhocResolution !== 'no-changes-needed') { // 2026-12-06: any resolution but no-changes-needed (was implemented|null; 'needs-human-decision' slipped through to done)
        return {
          succeeded: false,
          reason: 'empty diff on an implemented adhoc draft: nothing landed',
          status: 'needs-clarification',
        };
      }
      // 2026-12-03 (this task): an adhoc draft that named files to change but produced
      // nothing is a failed draft, not a legitimate noop. Block it for human review.
      if (artifact.reason === 'empty draft: no diff for a task that names files to change') {
        return {
          succeeded: false,
          reason: artifact.reason,
          status: 'blocked',
        };
      }
      abandonBranch();
      runTaskResolvedHook({ task, brainDumpPath, note: artifact.reason });
      return { succeeded: true, doneMarker: artifact.reason };
    }

    // A decomposed adhoc parent (applyAdhocDiff) does NOT complete -- it becomes a
    // coordinator in queue/coordinating/ tracking the sub-tasks it just queued.
    // recordApplyOutcome maps `coordinating` to its own applyStage / task.status, and
    // apply-task.sh moves the file to queue/coordinating/.
    // One-piece case: decompose yielded exactly one sub-task, so skip the hub and
    // proceed with the sub-task's sharper text. The task's adhocResolution is already
    // set to 'implemented' by applyAdhocDiff, so it will fall through to the normal
    // implementation path below.
    if (artifact && artifact.onePiece) {
      abandonBranch();
      runTaskResolvedHook({ task, brainDumpPath, note: artifact.reason });
      return { succeeded: true, doneMarker: artifact.reason };
    }
    // A split request is now the last step of a chain (apply-adhoc-diff.js cutRequestIntoChain): it goes back to the queue.
    if (artifact && artifact.requeue) {
      abandonBranch();
      return { requeue: true, reason: artifact.reason };
    }
    if (artifact && artifact.coordinating) {
      abandonBranch();
      runTaskResolvedHook({ task, brainDumpPath, note: artifact.reason });
      return { coordinating: true, subTasks: artifact.subTasks, reason: artifact.reason, hubSerial: artifact.hubSerial, hubLabel: artifact.hubLabel, ownerGates: artifact.ownerGates };
    }

    // A Group A `apply` can also return { succeeded:false, needsConfirmation:true } to
    // hold the task at queue/awaiting-confirm/ for a human before anything is written --
    // pipeline_forensics does this so its ranked report is read before a fix candidate is
    // filed. Without this, the artifact has no `file` and the git-branch-diff staging
    // below runs `git add [undefined]` -> "fatal: pathspec 'undefined' did not match any
    // files" (confirmed live 2026-09-01, the first real forensic report). The delete-mode
    // needsConfirmation gate above only covers usesGroupB tasks; this is its Group A
    // counterpart. recordApplyOutcome routes `needsConfirmation` to awaiting-confirm/.
    if (artifact && artifact.needsConfirmation) {
      abandonBranch();
      return artifact;
    }

    // Group A functions return { file: '...' } (one artifact); Group B returns
    // { files: [...] } (one or more). Normalize to an array so both shapes stage
    // correctly regardless of which path produced the artifact.
    const filesToAdd = artifact.files || [artifact.file];
    assertStageableFiles(task, filesToAdd);

    // The durable task log: a curated snapshot of task.history (+ a few terminal fields),
    // written to task-logs/<id>.json for the user's own local reference -- see
    // task-log-store.js's header for why this can't just be the queue/ file the rest of
    // apply-task.js already works with. RE-EVALUATED 2026-09-15 (see .gitignore's own
    // comment on task-logs/): this repo is public, and the log retains a task's full
    // rawText/implementResponse/planResponse verbatim, which for a brain_dump-derived
    // task is the user's own free-typed personal/business note content -- no longer
    // staged/committed/pushed, written to disk only.
    // HUB0280-04: stamp the task's recorded model compute (tokens, model time) on the log; a missing database or any failure just leaves it off.
    writeTaskLogFile(repoRoot, task, { compute: taskComputeForLog(pipelineDir, task.id) });
    gitRunner.add(filesToAdd);
    // The commit takes the whole index, so anything already staged beside the reviewed files would ride into the pushed branch unreviewed
    // (2026-12-13: a branch carried two files the review never saw). Quarantine them in a labelled stash and fail, naming them.
    const refused = refuseUnreviewedStaged({ gitRunner, filesToAdd, task });
    if (refused) {
      abandonBranch();
      return { succeeded: false, reason: refused.reason };
    }

    const msgPath = path.join(require('os').tmpdir(), `apply-commit-msg-${task.id}.txt`);
    const commitMessage = [
      task.title,
      '',
      `Task: ${task.id} (${task.domain}/${task.source})`,
      '',
      coAuthorTrailer(task),
    ].join('\n');
    fs.writeFileSync(msgPath, commitMessage);
    try {
      gitRunner.commit(msgPath);
    } finally {
      fs.unlinkSync(msgPath);
    }

    if (commitsDirectlyToMain) {
      // Always pushes here, deliberately ignoring the global skipPush flag: unlike the
      // branch path below (where "commit locally, stop there" just leaves a harmless
      // unpushed branch for later inspection), a direct commit to main that's ahead of
      // origin gets silently destroyed by the very next apply's resetToMain() hard
      // reset -- leaving it unpushed would just recreate the exact data-loss bug this
      // whole path exists to fix. These domains' apply is additive-only doc content
      // that already passed the normal review gate before reaching here, so pushing
      // without the extra skipPush gate is the same risk profile as any other approved
      // task, not a new one.
      try {
        gitRunner.pushMain();
      } catch (pushErr) {
        // Deliberately NOT rolled back, unlike the branch path's push-failure rollback
        // below: the commit is real, already-reviewed work. Discarding it here would
        // recreate the loss this change exists to prevent. It stays local and goes out
        // with whatever push succeeds next -- only a sustained, repeated push failure
        // risks eventually losing it to a future resetToMain().
        return { succeeded: false, reason: `push to main failed after commit succeeded (kept local, not rolled back): ${pushErr.message}` };
      }
      return { succeeded: true, branch: gitRunner.mainBranch, pushed: true };
    }

    // Always pushes the branch now, regardless of skipPush -- confirmed live
    // 2026-08-16/17: an applied-but-unpushed agent/<id> branch is a real durability
    // risk, not just an inspection convenience. It sits invisible (queue/done/ reports
    // this task as succeeded either way, and nothing else in the dashboard
    // distinguishes "done and actually reachable" from "done, only copy is a local
    // branch"), and ~300 branches shaped exactly like this were eventually lost to a
    // bulk local branch cleanup with no warning. Pushing doesn't merge anything or
    // skip review -- the branch still needs a human (or arch_review/arch_import_
    // review's own follow-up) to actually land it on main -- it just means the one
    // copy of the applied work isn't purely local anymore. skipPush's only remaining
    // effect is whether this returns to main afterward or stays checked out on the
    // branch for local inspection -- that part of "Implement mode" is still worth
    // keeping, since it's genuinely about convenience, not about hiding the change.
    try {
      try {
        gitRunner.push(branchName);
      } catch (firstPushErr) {
        // A push that fails right after a good commit is often a server or network blip (2026-12-03: 'remote: fatal error in commit_refs_rules'): push the kept branch again before a paid redraft; a non-fast-forward rejection never succeeds again.
        if (isNonFastForward(firstPushErr) || !(typeof gitRunner.retryPush === 'function' && gitRunner.retryPush(branchName))) throw firstPushErr;
      }
    } catch (pushErr) {
      // Deliberately NOT rolled back, unlike the old behavior here: the commit is
      // real work that already passed review. Deleting the branch because a push
      // attempt failed would be strictly worse than leaving it local for a human (or
      // a later retry) to push by hand -- same reasoning as the direct-to-main path
      // above.
      return pushFailureResult(branchName, pushErr, 'push failed after commit succeeded (kept local, not rolled back)');
    }
    // task.firstBuild (first-build.js): the branch head, when the pushed change is the first build.
    recordFirstBuildHead(task, gitRunner.headSha?.(branchName)); announceReader(task, branchName, gitRunner.headSha?.(branchName));
    if (!skipPush) {
      gitRunner.checkoutMain();
    }

    runTaskResolvedHook({ task, brainDumpPath, note: `Implemented and pushed to branch ${branchName} -- Task: ${task.id}` });

    // Auto-drain (2026-08-20, blocked-drain.js -- see its own header for the full
    // design): a signature-scoped fix just landed for real (this is the genuine
    // committed-and-pushed outcome, not an earlier unconfirmed pass and not a "nothing
    // groundable" no-op, which returns doneMarker instead and never reaches this line) --
    // requeue every currently-stuck task sharing that failure signature.
    //   pipeline_self_audit    -> sweep queue/blocked/
    //   pipeline_forensics_fix -> sweep queue/blocked/ AND queue/needs-clarification/
    //     (2026-09-01: a forensic study clusters tasks that landed in either state, so the
    //     fix has to drain both -- otherwise confirming the report files the fix and
    //     nothing ever pulls the studied tasks back, the exact gap this closes).
    // Best-effort: a drain failure must never turn a real, successful apply into a reported
    // failure; the fix itself already landed regardless.
    const drainSources = { pipeline_self_audit: ['blocked'], pipeline_forensics_fix: ['blocked', 'needs-clarification'] };
    if (drainSources[task.source] && task.promptContext && task.promptContext.signature) {
      let requeuedIds = [];
      try {
        ({ requeuedIds } = requeueBlockedTasksForSignature(pipelineDir, task.promptContext.signature, { dirs: drainSources[task.source] }));
        if (requeuedIds.length > 0) {
          console.error(`[apply-task] auto-requeued ${requeuedIds.length} stuck task(s) sharing signature "${task.promptContext.signature}": ${requeuedIds.join(', ')}`);
        }
      } catch (e) {
        // Non-fatal: the fix already landed; the next scheduler pass will retry.
        console.warn("[apply-task] auto-requeue failed (non-fatal)", {
          requeuedIds,
          signature: task.promptContext.signature,
          message: e?.message ?? String(e),
          stack: e?.stack,
        });
      }
    }

    return { succeeded: true, branch: branchName, pushed: true };
  } catch (e) {
    const { cleanApplyStderr } = require('./apply-stderr-filter.js');
    const reason = e.stderr ? cleanApplyStderr(e.stderr.toString(), e.status) : e.message;
    return { succeeded: false, reason };
  } finally {
    inFlight.delete(key);
  }
}

// Mutates `task` in place with the outcome of an applyTask() result (history event, and
// on failure, blockedStage/blockedReason), returning the stage name written. Extracted
// from main() so this is unit-testable without spawning the CLI -- see its own inline
// comment on the apply-failed branch for why the stamping matters, not just the history
// event.
// Repo-level apply hold (HUB1303 3/3): an apply that fails on a dirty apply clone is a
// repo-wide condition, not a per-task draft failure. Hold the repo ONCE (getRepoApplyHold
// guards repeat writes) and leave the task approved -- no blocked transition for it.
//
// HUB1312 4/5: the hold string now NAMES each dirty file, includes the
// `git update-index --assume-unchanged <path>` fix line for each, and lists the
// untrack-and-ignore alternative as text only. No git command is executed -- the
// `update-index` reference appears in hold strings only. Deduplication is the same
// `setRepoApplyHold` guard that already exists: a no-origin repo yields one
// 'no origin remote' hold across all queued tasks in the once-per-batch preflight.
const DIRTY_CLONE_RE = /apply clone is dirty/i;

// Build the hold text for a dirty-clone failure: names each listed runtime file,
// includes the `git update-index --assume-unchanged <path>` fix line for each, and
// lists the untrack-and-ignore alternative as text only. No git command is executed.
function buildDirtyHoldText(files, repo) {
  const repoLabel = repo || 'unknown repo';
  const fileLines = (Array.isArray(files) && files.length)
    ? files.map((f) => `  - ${f}`).join('\n')
    : '  (none listed)';
  const fixLines = (Array.isArray(files) && files.length)
    ? files.map((f) => `git update-index --assume-unchanged ${f}`).join('\n')
    : '';
  const parts = [
    `Hold: dirty apply clone in ${repoLabel}`,
    '',
    'Dirty files:',
    fileLines,
  ];
  if (fixLines) {
    parts.push('', `Fix: run each of the following, then retry:`, fixLines);
  }
  parts.push(
    '',
    'Alternative (text only, not executed): for each file, `git rm --cached <file>` then add to .gitignore, then retry.',
  );
  return parts.join('\n');
}

// Build the hold text for a no-origin-remote failure. A single such hold is emitted
// per repo (deduped by setRepoApplyHold) so a no-origin repo yields one 'no origin
// remote' hold across all queued tasks in the once-per-batch preflight.
function buildNoOriginHoldText(repo) {
  const repoLabel = repo || 'unknown repo';
  return `Hold: no origin remote in ${repoLabel} -- cannot apply without an origin remote.`;
}

function holdRepoForDirtyClone(result, repo) {
  repo = repo || result.applyRepoRoot || getConfig().applyRepoRoot;
  if (!repo) return false;
  if (!getRepoApplyHold(repo)) {
    const files = Array.isArray(result.dirtyFiles) ? result.dirtyFiles : [];
    const noOrigin = !!result.noOrigin;
    const reason = noOrigin ? 'no-origin-remote' : 'unattributable-dirt';
    const hold = noOrigin ? buildNoOriginHoldText(repo) : buildDirtyHoldText(files, repo);
    setRepoApplyHold(repo, { reason, files, hold });
  }
  return true;
}

function recordApplyOutcome(task, result) {
  if (!result.succeeded && DIRTY_CLONE_RE.test(String(result.reason || ''))) {
    holdRepoForDirtyClone(result);
    return 'apply-held';
  }
  // Transient remote failure (DNS or connect error, see src/lib/transient-remote-error.js): the
  // batch never reached the apply step, so the task is retryable, not blocked. Every deferral is
  // recorded as an 'apply.deferred' history event and counted in transientDeferrals.
  if (result.transient) {
    task.status = 'retryable';
    delete task.blockedStage;
    delete task.blockedReason;
    task.transientDeferrals = (task.transientDeferrals || 0) + 1;
    appendHistoryEvent(task, 'apply.deferred', `host=${result.host || 'unknown'} ${result.gitError || result.reason || ''}`.slice(0, 400));
    return 'apply-deferred';
  }
  // 'Applied locally, push pending' (a good commit whose push failed twice): the record stays in approved/ like a transient remote failure, and the next
  // apply pass pushes the kept branch (see the top of applyTask) instead of sending the task back for a paid redraft.
  if (result.pushPending && result.branch) {
    const first = !task.pushPending;
    task.status = 'retryable';
    delete task.blockedStage;
    delete task.blockedReason;
    task.pushPending = { branch: result.branch, since: (task.pushPending && task.pushPending.since) || new Date().toISOString(), lastError: String(result.reason || '').slice(0, 400) };
    if (first) appendHistoryEvent(task, 'apply.push-pending', `applied locally on ${result.branch}, push pending: ${task.pushPending.lastError}`.slice(0, 400));
    return 'apply-push-pending';
  }
  if (result.succeeded && task.pushPending) delete task.pushPending;
  // The request became the last step of a chain: an ordinary queued task again, not done and not failed.
  if (result.requeue) {
    delete task.status;
    delete task.blockedStage;
    delete task.blockedReason;
    appendHistoryEvent(task, 'requeued', result.reason);
    return 'requeue';
  }
  // Precedence matches apply-task.sh's move logic: `coordinating` (a decomposed parent
  // that now tracks its sub-tasks) and `needsConfirmation` (a human hold) are both checked
  // before succeeded/failed -- neither reports succeeded:true but neither is a failure.
  const applyStage = result.coordinating ? 'coordinating'
    : result.needsConfirmation ? 'awaiting-confirm'
      : (result.succeeded ? 'applied' : 'apply-failed');
  // Hub-apply-routing hook (S2 of the hub-tasks extraction, 2026-09-23): the hub-record
  // stamping this used to do inline (subTasks/progress init, hubSerial/hubLabel/title,
  // parentHub) is resolved through hub-apply-routing.js's swap point instead, so this file
  // doesn't need to know the hub record's shape once the kernel moves out. Defaults to
  // exactly today's behaviour.
  if (applyStage === 'coordinating') {
    getHubApplyRouting().applyCoordinatingOutcome(task, result);
  }
  // An apply-failed task lands in queue/blocked/ next (apply-task.sh's own move), the same
  // directory reject-retry-check.js scans for blockedStage==='review' to auto-requeue. A
  // task that reached apply (i.e. got APPROVED) can still carry a stale blockedStage:
  // 'review'/blockedReason from an EARLIER, already-resolved review rejection -- approval
  // never clears those fields, only overwrites them on a NEW block. Confirmed live
  // 2026-08-18: a real apply failure (the --recount bug in apply-adhoc-diff.js) got
  // silently reclassified as a review rejection purely because of this leftover field, and
  // reject-retry-check.js discarded an already-approved, human-confirmed diff for a full
  // blind redraft instead of just leaving the apply failure for a human to look at. Stamp
  // this failure's OWN blockedStage/blockedReason here so that leftover field can never
  // survive past a real apply attempt -- 'apply' is deliberately not 'review', so
  // isReviewRejection() in reject-retry-check.js won't match it.
  if (applyStage === 'apply-failed') {
    task.blockedStage = 'apply';
    task.blockedReason = result.reason;
  }
  // Keep task.status in step with the queue directory apply-task.sh moves the file to next
  // (applied -> done/, apply-failed -> blocked/, awaiting-confirm -> awaiting-confirm/) --
  // same reason review-task.js's main() now does: the dashboard list view reads task.status
  // straight through, and nothing downstream of local-draft.js was updating it.
  task.status = { applied: 'done', 'apply-failed': 'blocked', 'awaiting-confirm': 'awaiting-confirm', coordinating: 'coordinating' }[applyStage];
  const marker = result.doneMarker || result.branch || result.reason;
  appendHistoryEvent(task, applyStage, marker);
  // HUB0116 (silent-catch in the apply path): the crash used to land a task in
  // queue/blocked/ whose history ended at 'approved' with nothing after it -- the
  // 'apply-failed' entry above records the stage, but consumers triaging blocked tasks
  // (and the local-draft/review-stage convention, see task-history.js's stage vocabulary)
  // scan for a 'blocked' entry that names the WHY. Record the blockedReason itself as a
  // 'blocked' history event, on top of the stage entry -- this runs before main()/
  // mainBatch() write the task file back, which is before apply-task.sh's own move into
  // queue/blocked/, so the reason is persisted in the file that ends up in blocked/.
  if (applyStage === 'apply-failed') {
    appendHistoryEvent(task, 'blocked', task.blockedReason);
  }

  // Apply-time no-op stamp (2026-09-10): a `skipped` apply -- empty/degenerate implement,
  // "no candidates in implement response -- nothing to apply" -- still returns
  // succeeded:true, so `applied` was every such task's last event and it read as SHIPPED
  // until task-log-reconcile.js's periodic sweep eventually re-classified it. That window
  // is exactly why pipeline_debrief's "N completed" headline kept over-counting ~24x.
  // Close a plain no-op here instead of waiting for the sweep (which respects an existing
  // terminal event, so this is not a conflict). Review sources are deliberately skipped:
  // their "false positive" outcome is a `dismissed`, a distinction only the sweep's
  // reviewDisposition/verdict-text checks can draw -- stamping `noop` here would lock that
  // out (STABLE_TERMINAL_STAGES is never re-opened).
  if (applyStage === 'applied' && isNoopApplyDetail(marker)) {
    const isReviewSource = /_review(_digest)?$/.test(String(resolveSourceName(task) || ''));
    if (!isReviewSource) {
      task.terminalDisposition = 'noop';
      // Says "verdict", not "apply": noop is a triage/verdict outcome, not a change application (brain dump: 18 of 25 triage tasks read 'noop: no-op apply').
      // Records written before 2026-10-01 carry the old wording; nothing matches on this text, so both read the same.
      appendHistoryEvent(task, 'noop', `no-op verdict: ${String(marker || '').slice(0, 200)}`);
    }
  }
  return applyStage;
}

// Apply many directToMain (candidate-doc / *_review triage) tasks under ONE
// fetch+reset+commit+push instead of one per task. These sources' apply is an additive
// append to a Docs/*_CANDIDATES.md file that already passed review; committing+pushing each
// one individually (forced, because an unpushed commit ahead of origin is destroyed by the
// next apply's resetToMain -- see the commitsDirectlyToMain block in applyTask) turned a
// 140-task backlog drain into 140 tiny commits pushed to master. Batching keeps the exact
// same git effect (append + commit + push to main) but as a single commit.
//
// Returns { results: { <taskId>: { succeeded, doneMarker?, reason? } }, committed, pushed?, branch? }.
// A task whose source is NOT directToMain is refused here (results[id].succeeded=false) --
// the caller must send those through the per-task applyTask path.
// node apply-task.js --partition <file...>  -> { direct: [...], other: [...] }
// Splits approved task files into the directToMain set (batchable by --batch) and the rest
// (per-task applyTask). A file that can't be read/classified goes to `other` so the normal
// path reports its failure properly.
// node apply-task.js --batch <file...>  -> { batch: true, results: [{ taskId, path, succeeded, needsConfirmation, doneMarker?, reason? }] }
// Writes each task file back in place (recordApplyOutcome -> status/history) before the
// caller moves it, exactly like the single-task path.

// 2026-09-18 (brain-dump bd-1789602146764): the ONE place an uncaught exception from
// applyTask/applyDirectToMainBatch is turned into a real, informative
// {succeeded:false, reason} instead of crashing this process before recordApplyOutcome
// ever runs -- see mainBatch()'s own comment below for the full incident this closes.
// Exported so this exact behavior (does a throw become a real reason, not a silent
// process death) is directly unit-testable without spawning the CLI.
function safeApplyCall(fn, label) {
  try {
    return fn();
  } catch (e) {
    // A transient remote failure (src/lib/transient-remote-error.js) keeps its classification so
    // recordApplyOutcome can mark the task retryable instead of blocked.
    if (e && e.transient) {
      return { succeeded: false, transient: true, host: e.host, gitError: e.gitError, taskIds: e.taskIds, reason: `${label} deferred, remote unreachable: ${e.message}` };
    }
    return { succeeded: false, reason: `${label} crashed before producing a result: ${e.message}${e.stack ? `\n${e.stack.split('\n').slice(1, 4).join('\n')}` : ''}` };
  }
}

// Per-project apply working copy (src/apply-workdir.js, docs/apply-workdir.md). Resolves the
// git-mutating destination for this stage: an explicit AGENT_MANAGER_APPLY_REPO_ROOT wins,
// 'in-place' (the default) is repoRoot unchanged, and 'dedicated' prepares a separate clone
// that is reset to origin before each run. The owner checkout is never the 'dedicated' target.
function prepareApplyRepoRoot(pipelineDir) {
  const { resolveApplyWorkdir, prepareApplyWorkdir } = require('./apply-workdir.js');
  const repoRoot = process.env.AGENT_MANAGER_REPO_ROOT;
  const dest = resolveApplyWorkdir({ repoRoot, pipelineDir, env: process.env });
  if (dest !== repoRoot && dest !== process.env.AGENT_MANAGER_APPLY_REPO_ROOT) {
    prepareApplyWorkdir({ repoRoot, workdir: dest });
  }
  return dest;
}

function mainBatch() {
  // applyRepoRoot (see config.js's own comment): the real git-mutating destination,
  // deliberately separate from repoRoot when AGENT_MANAGER_APPLY_REPO_ROOT is set --
  // never the shared interactive checkout, so a human's uncommitted work in repoRoot
  // can't be auto-stashed by this batch's own resetToMain() calls.
  const { pipelineDir, secondBrainDir, brainDumpPath } = getConfig();
  const applyRepoRoot = prepareApplyRepoRoot(pipelineDir);
  const paths = process.argv.slice(3);
  const loaded = [];
  const out = [];
  for (const p of paths) {
    try {
      const t = JSON.parse(fs.readFileSync(p, 'utf8'));
      loaded.push({ task: t, path: p });
    } catch (e) {
      out.push({ path: p, succeeded: false, reason: `Could not read/parse task JSON: ${e.message}` });
    }
  }

  // 2026-09-18 (brain-dump bd-1789602146764): applyDirectToMainBatch used to be called
  // with no surrounding try/catch -- an uncaught exception inside it (or applyTask, in
  // main() below) crashed this whole process before ANY of the loaded tasks' results got
  // written or even returned, so apply-task.sh's own $result capture came back empty, its
  // own succeeded="false" fallback moved the file to queue/blocked/, and NOTHING ever
  // called recordApplyOutcome to set blockedReason/blockedStage/a history event -- a task
  // lands in blocked/ with zero diagnostic trail, its real crash message visible only in
  // whatever caught the process's stderr (a daemon log, easy to miss, easy to rotate
  // away). Confirmed live: 3 real tasks (observability_review + 2 brain_dump_sort) sat in
  // exactly this state, `status:'approved'`, no blockedReason, no blockedStage, history
  // ending cleanly at 'approved' with nothing after it. Every EXPLICIT
  // `{succeeded:false, reason: ...}` return in this file already carries a reason --
  // recordApplyOutcome (below) already turns that into the correct blockedReason/
  // blockedStage/history write; the gap was only ever "does recordApplyOutcome get
  // CALLED at all when something throws instead of returning." safeApplyCall (below,
  // exported for direct unit testing of exactly this behavior) closes that gap.
  const batchOutcome = safeApplyCall(
    () => applyDirectToMainBatch(loaded.map((l) => l.task), { repoRoot: applyRepoRoot, pipelineDir, secondBrainDir, brainDumpPath }),
    'applyDirectToMainBatch',
  );
  let results;
  if (batchOutcome && batchOutcome.results) {
    results = batchOutcome.results;
  } else {
    // batchOutcome IS the synthesized {succeeded:false, reason} crash object -- apply it
    // to every task this batch was trying to process, since a crash inside
    // applyDirectToMainBatch gives no way to know which specific task caused it.
    results = {};
    for (const { task } of loaded) results[task.id] = batchOutcome;
  }

  for (const { task, path: p } of loaded) {
    const r = results[task.id] || { succeeded: false, reason: 'no batch result produced for this task' };
    recordApplyOutcome(task, r);
    try { fs.writeFileSync(p, JSON.stringify(task, null, 2)); } catch { /* non-fatal, same as single path */ }
    out.push({ taskId: task.id, path: p, succeeded: !!r.succeeded, needsConfirmation: !!r.needsConfirmation, coordinating: !!r.coordinating, deferred: !!r.transient, doneMarker: r.doneMarker, reason: r.reason });
  }
  process.stdout.write(JSON.stringify({ batch: true, results: out }));
}

function main() {
  if (process.argv[2] === '--partition') return mainPartition();
  if (process.argv[2] === '--batch') return mainBatch();

  const taskPath = process.argv[2];
  if (!taskPath) {
    process.stdout.write(JSON.stringify({ succeeded: false, reason: 'usage: node apply-task.js <task.json> | --partition <file...> | --batch <file...>' }));
    return;
  }

  // applyRepoRoot (see config.js's own comment): the real git-mutating destination,
  // deliberately separate from repoRoot when AGENT_MANAGER_APPLY_REPO_ROOT is set --
  // never the shared interactive checkout, so a human's uncommitted work in repoRoot
  // can't be auto-stashed by this apply's own resetToMain() call.
  const { pipelineDir, secondBrainDir, projectSearchIndexPath, deepDiveAnalysisDir, deepDiveCoveragePath, brainDumpPath } = getConfig();
  const applyRepoRoot = prepareApplyRepoRoot(pipelineDir);

  let task;
  try {
    task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  } catch (e) {
    process.stdout.write(JSON.stringify({ succeeded: false, reason: `Could not read/parse task JSON: ${e.message}` }));
    return;
  }

  // "Implement" mode, set by the dashboard's Project tab (or by hand) when a run should
  // commit locally without pushing -- see applyTask's skipPush param.
  const skipPush = process.env.AGENT_MANAGER_APPLY_SKIP_PUSH === 'true';

  // 2026-09-18 (brain-dump bd-1789602146764): see mainBatch()'s identical comment above
  // for the full incident -- an uncaught exception here used to crash this process before
  // recordApplyOutcome ever ran, landing the task in blocked/ (via apply-task.sh's own
  // succeeded="false" fallback on empty/unparseable stdout) with no blockedReason,
  // blockedStage, or history event at all.
  const result = safeApplyCall(
    () => applyTask(task, { repoRoot: applyRepoRoot, pipelineDir, secondBrainDir, projectSearchIndexPath, deepDiveAnalysisDir, deepDiveCoveragePath, brainDumpPath, skipPush }),
    'applyTask',
  );

  // Previously this module never wrote taskPath back at all -- a task landing in done/ or
  // blocked/ after this step carried no record it was ever applied: no timestamp, no
  // branch/commit info, no failure reason if apply itself failed. apply-task.sh (the
  // caller) moves the SAME file afterward, so writing it back here in place -- same
  // pattern local-draft.js/review-task.js already use -- lands before that move.
  const applyStage = recordApplyOutcome(task, result);
  try {
    fs.writeFileSync(taskPath, JSON.stringify(task, null, 2));
  } catch (e) {
    // Non-fatal -- the apply outcome itself (result, already computed above) is what
    // actually gates the caller's file-move decision; a failure to also persist the
    // history event shouldn't turn a real apply success into a reported failure.
    console.warn(`[apply-task] snapshot persist failed: task=${task.id ?? task.name ?? 'unknown-task'} path=${taskPath} error=${e.message}${e.code ? ` code=${e.code}` : ''}`);
  }

  process.stdout.write(JSON.stringify(result));
}

module.exports = { applyTask, recordApplyOutcome, applyDirectToMainBatch, safeApplyCall, holdRepoForDirtyClone };

if (require.main === module) {
  main();
}
