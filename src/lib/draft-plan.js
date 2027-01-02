'use strict';

// draft-plan.js -- extracted from src/local-draft.js ([[hub-task-integration]] node-module decompose).

const { resolveSourceName, getRegisteredSource } = require('../task-source-registry.js');
const { isCandidateFulfillmentSource, refreshCandidateFetchedFiles, isEmptyApprovalSource, isAdvisoryProseSource, parseHarnessQueries, runHarnessSearch, extractCandidateSnippet, distinctiveLine, findEditFarFromAnchor } = require('./harness-search.js');

const planLen = (r) => (r && !r.degenerate ? ((r.response || '').trim().length) : -1);

function buildResearchPlanTools(task) {
  return task.domain === 'research' ? { allowedTools: 'WebSearch,WebFetch', maxTurns: 8 } : null;
}

function computeAllowEmptyPlan(task) {
  return (isEmptyApprovalSource(task.source) && !isCandidateFulfillmentSource(task.source))
    || isAdvisoryProseSource(resolveSourceName(task));
}

function derivePlanCapContext(task) {
  const ruleId = (task.promptContext && (task.promptContext.originalRule || task.promptContext.rule)) || '';
  const expectedDisposition = (task.source === 'observability_review' && task.reviewDisposition === 'dismissed') ? 'dismiss' : null;
  return { ruleId, expectedDisposition };
}

module.exports = { buildResearchPlanTools, computeAllowEmptyPlan, planLen, derivePlanCapContext };
