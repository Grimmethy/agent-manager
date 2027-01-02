'use strict';

// draft-implement.js -- extracted from src/local-draft.js ([[hub-task-integration]] node-module decompose).

const { fetchForQueries: archImportFetch } = require('../arch-import-fetch.js');
const { resolveAccessibleRoots } = require('../accessible-roots.js');
const { providerFor, labelFor, resolveModelProfile } = require('../model-provider.js');
const { resolveSourceName, getRegisteredSource } = require('../task-source-registry.js');
const { isCandidateFulfillmentSource, refreshCandidateFetchedFiles, isEmptyApprovalSource, isAdvisoryProseSource, parseHarnessQueries, runHarnessSearch, extractCandidateSnippet, distinctiveLine, findEditFarFromAnchor } = require('./harness-search.js');
const { isOnline } = require('../connectivity-check.js');
const { buildResearchPlanTools, computeAllowEmptyPlan, planLen, derivePlanCapContext } = require('./draft-plan.js');

async function runHarnessSearchStep(task, projectSearchFetch, archImportFetch) {
  const sourceName = resolveSourceName(task);
  const harnessKind = getRegisteredSource(sourceName)?.harnessSearch;
  if (!harnessKind) return null;
  // Cross-repo (2026-09-04): every 'archImport'-kind source is fundamentally "what does
  // this pipeline's own code do" -- collapses to [repoRoot] with zero plugins loaded, so
  // this is additive only (see accessible-roots.js's own header for the incident this
  // closes). 'projectSearch' ignores `roots` entirely (external API, not a repo grep).
  const roots = resolveAccessibleRoots();
  return await runHarnessSearch(harnessKind, task, { projectSearchFetch, archImportFetch, roots, ...(harnessKind === 'projectSearch' ? { isOnlineFn: isOnline } : {}) });
}

async function executePlanRolls(callPlan, planLen, { substanceGated, recordModelCall, task }) {
  // Records the plan pass into model-stats.db, same as callImplementModel's own
  // recordModelCall below in this file -- previously the ONLY stage ever recorded there
  // at all, leaving the plan stage (and any re-roll -- a second, genuinely separate call)
  // entirely invisible to every cost/degenerate-rate/token-efficiency stat this pipeline
  // computes (2026-09-06, Grimmethy: "We need to fix cost tracking before we can even
  // begin to properly work on this problem"). recordModelCall may be omitted by a test
  // double, same optional-call convention callImplementModel's callers already rely on.
  let startedAt = new Date().toISOString();
  let startMs = Date.now();
  const planResult = await callPlan();
  if (recordModelCall) {
    recordModelCall({ taskId: task.id, model: labelFor(task), startedAt, latencyMs: Date.now() - startMs, result: planResult, source: task.source, stage: 'plan' });
  }
  // The optional RETRY_TEMPERATURE re-roll + its own recordModelCall around the second
  // call are owned by attemptSeedReroll (HUB0079 1/3), which runPlanPass invokes right
  // after this via handlePlanResult -- the call order is unchanged.
  return { planResult, totalAttempts: planResult.attempts || 1, reRolled: false, planLen };
}

function mergeAnswers(...lists) {
  const out = [];
  for (const p of lists.flat()) if (p && p.id && !out.some((o) => o.id === p.id)) out.push(p);
  return out;
}

function withCitedPrinciples(principles, text) {
  return principles.length ? `## Principles\n${principles.map((p) => `${p.id}: ${p.answer}`).join('\n')}\n\n${text}` : text;
}

module.exports = { runHarnessSearchStep, executePlanRolls, mergeAnswers, withCitedPrinciples };
