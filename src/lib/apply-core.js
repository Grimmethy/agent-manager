'use strict';

// apply-core.js -- extracted from src/apply-task.js ([[hub-task-integration]] node-module decompose).

const { getRegisteredSource, resolveSourceName, registerTaskSource } = require('../task-source-registry.js');
const { getCandidateSplitHubFiler } = require('../candidate-split-hub-route.js');
const { applySecondBrainNote, applyProjectSearchFindings, applyDeepDiveFindings, applyBrainDumpSort, applyPathPrefetchResolve, closeBrainDumpEntryResolved, applyResearchTask, isEffectivelyEmptyResponse, applyArchDiscoveryCandidates } = require('../apply-group-a.js');
const { applyGroupB, batchContainsDeleteMode } = require('../apply-group-b.js');
// Loads the task sources module for its load-time registerTaskSource() calls (the package's built-in sources); usesGroupB reads that registry, so removing this require changes which apply path a task takes.
require('../task-sources.js');

// Hook registry (step 1 of 4): named seams with today's behaviour as defaults.
function defaultHooks() {
  return {
    storeAdapter: { closeEntry: closeBrainDumpEntryResolved },
    taskResolved: ({ task, brainDumpPath, note }) => closeOriginatingBrainDumpEntry(task, brainDumpPath, note),
  };
}
const hooks = defaultHooks();

function setHook(name, impl) {
  if (!Object.prototype.hasOwnProperty.call(hooks, name)) throw new Error(`unknown hook "${name}"`);
  hooks[name] = impl;
}

function getHook(name) {
  return hooks[name];
}

function resetHooks() {
  Object.assign(hooks, defaultHooks());
}

function runTaskResolvedHook({ task, brainDumpPath, note }) {
  try {
    hooks.taskResolved({ task, brainDumpPath, note });
  } catch (e) {
    console.error(`[taskResolved hook] task ${task && task.id}: ${e && e.message ? e.message : e}`);
  }
}

function coAuthorTrailer(task) {
  const draftModel = task.draftModel || '';
  // Claude drafts come in two naming forms: 'claude:<name>' (colon form) and 'claude-<name>'
  // (hyphen form, which the cloud lanes stamp, e.g. claude-haiku-5-5). Both name a Claude
  // model, so both get the Claude trailer. The hyphen form keeps the whole model string,
  // since there is no prefix to strip.
  if (draftModel.startsWith('claude:')) {
    return `Co-Authored-By: Claude (${draftModel.slice('claude:'.length)}) <noreply@anthropic.com>`;
  }
  if (draftModel.startsWith('claude-')) {
    return `Co-Authored-By: Claude (${draftModel}) <noreply@anthropic.com>`;
  }
  // 2026-08-24 (Grimmethy: "Ornith is no longer the default model... reference local
  // instead") -- this used to hardcode "Ornith" as the local drafting model's identity,
  // which was already stale per this function's own comment above (dashboard-settings.json
  // pins qwen3.8:27b-q4_K_M, not literally "ornith"). Names whichever local model actually
  // drafted it instead of assuming a fixed brand.
  if (draftModel && draftModel !== 'ornith' && draftModel !== 'local') {
    return `Co-Authored-By: Local Model (${draftModel}) <noreply@agent-manager.local>`;
  }
  return 'Co-Authored-By: Local Model <noreply@agent-manager.local>';
}

function usesGroupB(task) {
  const source = getRegisteredSource(resolveSourceName(task));
  return !(source && typeof source.apply === 'function');
}

function applyCandidateSplit(task, source) {
  if (!source || typeof source.candidatesPath !== 'function') {
    throw new Error(`task ${task.id} has candidateSplitProposals but its source ("${resolveSourceName(task)}") has no registered candidatesPath to write them back to`);
  }
  // AC-1, AC-2, ... placeholder numbering -- parseArchDiscoveryCandidates (apply-group-a.js)
  // requires a real digit after "AC-" just to recognize a block boundary at all
  // (`/(?=^#{1,6}\s*AC-\d+)/m`); applyArchDiscoveryCandidates re-derives the REAL id from
  // whatever already exists in the target doc regardless of what's written here (same
  // "the real numbering is assigned when this is written to the doc" convention
  // backlogDecompositionImplementPrompt already tells the model directly), so these only
  // need to be valid enough to parse, never actually correct.
  const markdown = task.candidateSplitProposals.map((c, i) => [
    `### AC-${i + 1} · ${c.title}`,
    'Strength: Strong',
    // Split-Depth: N -- nextCandidateFulfillmentTask refuses to pre-split a candidate at
    // depth >= 1, the hard one-level recursion stop for the deterministic pre-split gate.
    c.splitDepth ? `Split-Depth: ${c.splitDepth}` : '',
    c.files ? `Files: ${c.files}` : '',
    // Placeholder, index-space local to THIS split batch -- candidate-docs.js's
    // applyArchDiscoveryCandidates resolves it to the sibling's REAL AC-NNN id (known
    // only once ids are actually assigned, in the same pass) and rewrites this into a
    // real `Depends-On: AC-NNN` line before the doc is ever saved. See
    // prompts.js's candidateSplitInstructions for the incident this fixes.
    Number.isInteger(c.dependsOn) ? `Depends-On-Index: ${c.dependsOn}` : '',
    '',
    'Problem:', c.problem,
    '',
    'Solution:', c.solution,
    '',
    'Benefits:', c.benefits || '(not specified)',
  ].join('\n')).join('\n\n');
  const result = applyArchDiscoveryCandidates({
    implementResponse: markdown,
    candidatesPath: source.candidatesPath(),
    ...(source.candidateDocTitle ? { docTitle: source.candidateDocTitle } : {}),
  });
  if (result.skipped) {
    // parseArchDiscoveryCandidates found nothing parseable -- parseCandidateSplit already
    // validated title/problem/solution are non-empty strings, so this would mean a
    // markdown-escaping edge case, not a legitimately-empty split.
    throw new Error(`candidate split approved but produced no parseable sub-candidate(s): ${result.reason}`);
  }
  // Same shape applyArchDiscoveryCandidates always returns ({file, candidateCount,
  // candidateIds}) -- identical to what arch_discovery's own registered `apply` hands
  // back for the exact same appender, so the generic "Group A returns {file: '...'}"
  // handling a few lines below this function's own caller already has picks it up with
  // no special-casing needed.
  return result;
}

// Apply-only registry entries (AC-212, rebased 2026-12-10): writeArtifact is ONE getRegisteredSource -> source.apply dispatch.
// The three paths that are not a task source's own apply (a split routed to a coordinator hub, a plain candidate split, and the
// Group B JSON patch) are registry entries with applyOnly:true, so getRegisteredSources() (task generation, priority maps, domains,
// topology) never enumerates them. applyEntryName() is the only place that reads candidateSplitProposals / candidateSplitRoute / the task group.

// A split the draft routed to the hub system becomes real, ordered sub-tasks under a coordinator; applyCandidateSplitAsHub lives in
// the agent-manager-hub-tasks plugin. HUB0741 1/5 (2026-11-18) made the filer injectable (opts.hubFiler) but its callers never passed
// one, so a hub-routed split failed with 'hub filer not provided'; an injected filer wins, else the registered one
// (candidate-split-hub-route.js). Never falls back to the plain split path.
function applyHubCandidateSplit({ task, pipelineDir, hubFiler }) {
  const filer = hubFiler || getCandidateSplitHubFiler();
  if (!filer) {
    throw new Error(`task ${task.id}: candidate split routed to a coordinator hub, but no hub-task filer was injected or registered -- load/register the agent-manager-hub-tasks plugin (AGENT_MANAGER_REGISTER_PATH)`);
  }
  return filer.applyCandidateSplitAsHub(task, pipelineDir);
}

function applyPlainCandidateSplit({ task }) {
  return applyCandidateSplit(task, getRegisteredSource(resolveSourceName(task)));
}

function applyGroupBEntry({ implementResponse, repoRoot, pipelineDir }) {
  // Confirmed live 2026-08-22: several Group B sources (arch_review, observability_fix, performance_fix, pipeline_self_audit, ...) are
  // told to output the empty string when there is genuinely nothing to change, and review already approves that
  // (review-task.js EMPTY_APPROVAL_SOURCES); apply must skip cleanly instead of failing in applyGroupB's JSON.parse (a real 6-task
  // cluster in queue/blocked/). Same {skipped, reason} shape as apply-group-a.js applyVerdictOnly.
  if (isEffectivelyEmptyResponse(implementResponse)) {
    return { skipped: true, reason: 'no code change needed (empty implement response, already approved at review)' };
  }
  // A plain-text refusal ("FALSE POSITIVE -- the real file already contains the fix") is a legitimate approved answer too
  // (observability-fix-ac-45/ac-59 were blocked on it). Anchored to the START of the trimmed response: real Group B JSON always
  // begins with [ or {, so a change whose content mentions "false positive" can never misfire.
  if (/^false[\s-]?positive\b/i.test(String(implementResponse || '').trim())) {
    return { skipped: true, reason: `false positive (already fixed / no code change needed): ${String(implementResponse).trim().slice(0, 300)}` };
  }
  return applyGroupB({ implementResponse, repoRoot, pipelineDir });
}

const APPLY_ONLY_ENTRIES = {
  'hub-candidate-split': applyHubCandidateSplit,
  'candidate-split': applyPlainCandidateSplit,
  'group-b': applyGroupBEntry,
};

function ensureApplyEntries() {
  for (const [name, apply] of Object.entries(APPLY_ONLY_ENTRIES)) {
    if (!getRegisteredSource(name)) registerTaskSource(name, { applyOnly: true, apply });
  }
}
ensureApplyEntries();

// The registry entry that applies this task. Most protected case first: a split must reach its proposals writer even when the
// origin source has its own apply.
function applyEntryName(task) {
  ensureApplyEntries(); // idempotent; survives clearRegistry() in tests
  if (Array.isArray(task.candidateSplitProposals) && task.candidateSplitProposals.length > 0) {
    return task.candidateSplitRoute === 'hub' ? 'hub-candidate-split' : 'candidate-split';
  }
  return usesGroupB(task) ? 'group-b' : resolveSourceName(task);
}

// opts.hubFiler (optional): a hub-task filer injected by the caller (HUB0741); otherwise the registered one is used.
function writeArtifact(task, repoRoot, pipelineDir, opts = {}) {
  const name = applyEntryName(task);
  const source = getRegisteredSource(name);
  if (!source || typeof source.apply !== 'function') {
    throw new Error(`task ${task.id}: no registered apply entry "${name}"`);
  }
  try {
    return source.apply({ implementResponse: task.implementResponse, repoRoot, pipelineDir, task, hubFiler: (opts && opts.hubFiler) || null });
  } catch (e) {
    if (e && typeof e.message === 'string') e.message = `[apply entry "${name}", task ${task.id}] ${e.message}`;
    throw e;
  }
}

function closeOriginatingBrainDumpEntry(task, brainDumpPath, note) {
  // research (Brain Dump #1 follow-up, 2026-08-17): same shape as adhoc -- a
  // brainDumpEntryId only ever appears on a task queued by applyBrainDumpSort's own
  // requiresResearch branch, so this is unambiguous the same way adhoc's own check is.
  if (task.domain !== 'adhoc' && task.domain !== 'research') return;
  const brainDumpEntryId = task.promptContext && task.promptContext.brainDumpEntryId;
  if (!brainDumpEntryId) return;
  try {
    getHook('storeAdapter').closeEntry({ brainDumpPath, brainDumpEntryId, note });
  } catch (e) {
    // Never let bookkeeping failure turn a real, already-applied fix into a reported
    // apply failure -- same "recording shouldn't break the real feature" contract
    // model_stats_client.py's own header states for its own best-effort writes.
  }
}

function assertStageableFiles(task, files) {
  if (!Array.isArray(files) || files.length === 0 || !files.every((f) => typeof f === 'string' && f.length > 0)) {
    throw new Error(`task ${task.id}: no target file path`);
  }
}

// A digest record (observability-digest-<repo>-<date>, source observability_review or performance_review) that produced NOTHING to stage has nothing to
// apply: it finishes as a skipped no-op with the reason, instead of blocking as 'no target file path' (2026-11-25: four such records sat blocked for
// days). Returns a skipped artifact for that case, null for anything else (a non-digest with no files still throws in assertStageableFiles). A digest whose
// own history shows an earlier apply crash (the dirty-clone crash) may have lost its files, so it is NOT closed quietly: it throws an error that names
// the digest, its repo and that crash.
const DIGEST_ID_RE = /^((?:observability|performance)-digest)-(.+)-\d{8}$/;
function emptyDigestSkip(task, artifact) {
  const id = String((task && task.id) || '');
  const m = DIGEST_ID_RE.exec(id);
  const isDigest = !!m || (task && (task.source === 'observability_review' || task.source === 'performance_review') && /-digest-/.test(id));
  if (!isDigest) return null;
  const files = artifact && (artifact.files || (artifact.file === undefined ? undefined : [artifact.file]));
  const stageable = Array.isArray(files) && files.length > 0 && files.every((f) => typeof f === 'string' && f.length > 0);
  if (stageable) return null;
  const repo = m ? m[2] : 'unknown repo';
  const crash = ((task && task.history) || []).find((h) => /crashed/i.test(String(h && (h.detail || h.stage || ''))));
  if (crash) throw new Error(`task ${id}: the ${m ? m[1] : 'digest'} for ${repo} has no target file path, and its history shows an earlier crash that may have lost them: ${String(crash.detail || crash.stage).slice(0, 160)}`);
  return { skipped: true, reason: `nothing to apply: the ${m ? m[1] : 'digest'} for ${repo} produced no files to stage (${id})` };
}

module.exports = { setHook, getHook, resetHooks, runTaskResolvedHook, emptyDigestSkip, coAuthorTrailer, usesGroupB, applyCandidateSplit, applyEntryName, writeArtifact, closeOriginatingBrainDumpEntry, assertStageableFiles };
