'use strict';

// Pure revision-decision helpers: fingerprint a plan, compare a blocked plan with a new one,
// and count claims that have made no progress (no recorded result and no revised plan).
// No I/O, no timers, no side effects -- pure computation only.
//
// Consumers:
//   - countTrueRepeats is used by src/claim-repeat-guard.js to count genuine unprogressed claims.
//   - revisionDecision is used by the claim-repeat guard (and the needs-clarification triage)
//     to decide whether a re-claim with a new plan should proceed or be moved to needs-clarification.
//   - planFingerprint is the building block for revisionDecision.

// Extract stable identifying fields from a plan object. The fields are the ones that
// distinguish one editing pass from another: which files it touches (editTargets) and
// the textual content of the plan (description, acceptanceCriteria). Order is canonical
// so the same plan always yields the same fingerprint.
function planFingerprint(plan) {
  if (!plan || typeof plan !== 'object') return '';
  const targets = Array.isArray(plan.editTargets) ? plan.editTargets.slice().sort() : [];
  const normalized = {
    editTargets: targets,
    description: typeof plan.description === 'string' ? plan.description.trim() : '',
    acceptanceCriteria: typeof plan.acceptanceCriteria === 'string' ? plan.acceptanceCriteria.trim() : '',
  };
  return JSON.stringify(normalized);
}

// Compare a previously-blocked plan with a new plan being submitted for the same task.
// Returns:
//   { decision: 'proceed' } when the new plan differs from the blocked plan in fingerprint
//     or edit targets -- the worker has actually changed what it intends to do.
//   { decision: 'needs-clarification', missingPaths: [...] } when the new plan is identical
//     to the blocked plan -- the worker is re-submitting the same thing and needs to
//     provide missing paths or a different approach.
//
// `missingPaths` lists the paths that the blocked plan referenced but the new plan does
// not, when the fingerprints are identical (the new plan dropped paths without explaining).
function revisionDecision(previousBlock, newPlan) {
  const prevFp = planFingerprint(previousBlock && previousBlock.plan);
  const newFp = planFingerprint(newPlan);
  if (prevFp !== newFp) {
    return { decision: 'proceed' };
  }
  // Fingerprints match -- check edit targets specifically.
  const prevTargets = Array.isArray(previousBlock && previousBlock.plan && previousBlock.plan.editTargets)
    ? previousBlock.plan.editTargets.slice().sort() : [];
  const newTargets = Array.isArray(newPlan && newPlan.editTargets)
    ? newPlan.editTargets.slice().sort() : [];
  if (JSON.stringify(prevTargets) !== JSON.stringify(newTargets)) {
    return { decision: 'proceed' };
  }
  // Identical plans -- compute missing paths (in prev but not in new).
  const prevSet = new Set(prevTargets);
  const missingPaths = prevTargets.filter((t) => !prevSet.has(t) || !newTargets.includes(t));
  // If targets are truly identical, missingPaths is empty -- the worker needs to change something.
  return { decision: 'needs-clarification', missingPaths };
}

// Count claims that have made no progress: no recorded result and no revised plan.
// A "true repeat" is a claim that neither completed its work (result) nor produced a
// revised plan -- it is genuinely stuck, not just iterating.
//
// `claims` is an array of claim objects. Each claim may have:
//   - result: a recorded outcome (string or object)
//   - revisedPlan: a new plan object
//   - other fields (timestamp, taskId, etc.)
function countTrueRepeats(claims) {
  if (!Array.isArray(claims)) return 0;
  let count = 0;
  for (const claim of claims) {
    if (!claim || typeof claim !== 'object') continue;
    const hasResult = claim.result !== undefined && claim.result !== null && claim.result !== '';
    const hasRevisedPlan = claim.revisedPlan !== undefined && claim.revisedPlan !== null;
    if (!hasResult && !hasRevisedPlan) {
      count += 1;
    }
  }
  return count;
}

module.exports = { planFingerprint, revisionDecision, countTrueRepeats };
