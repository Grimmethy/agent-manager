// Needs-Work drain handler (FF-5, piece 5a).
//
// Extends the drain loop to handle tasks in needs-work state. Picks up tasks
// that have been sent back for revision after review, applies reviewer feedback
// from the claim record, re-runs verification, and transitions to
// ready-to-merge on success or back to needs-work with the next reviewer's
// feedback on failure.
//
// Includes a 3-attempt retry cap to avoid infinite loops on persistent review
// conflicts. The cap is tracked in the task's claim record (claim.retryCount).
//
// No side effects beyond task state transitions. Safe to call from the drain
// loop.

const { isReviewCapable } = require('../node-capabilities');

const MAX_RETRIES = 3;

// Handles a single needs-work task. Returns a result object indicating what
// happened (retried, merged, or blocked).
async function handleNeedsWork({ taskId, claim, node, env = process.env, deps = {} }) {
  // Injection seam for tests; production callers pass no deps and get the stubs below.
  const apply = deps.applySuggestedChanges || applySuggestedChanges;
  const verify = deps.runVerification || runVerification;
  // Gate: only review-capable nodes run the full pipeline.
  if (!isReviewCapable(node.id, env)) {
    return { action: 'handoff', reason: 'node not review-capable' };
  }

  // Check retry cap.
  const retryCount = claim.retryCount || 0;
  if (retryCount >= MAX_RETRIES) {
    return { action: 'block', reason: 'retry cap exceeded', retryCount };
  }

  // Apply the highest-quality review's suggested changes.
  const bestReview = claim.reviews && claim.reviews.reduce((best, r) =>
    (r.qualityScore > (best?.qualityScore || 0)) ? r : best
  , null);

  if (!bestReview || !bestReview.suggestedChanges) {
    return { action: 'block', reason: 'no review with suggested changes found' };
  }

  // Apply changes to the working branch (caller must provide applyChanges).
  // This is a placeholder; the actual implementation would use the atomizer
  // or diff-applier from the node's working directory.
  const applied = await apply(claim.workingBranch, bestReview.suggestedChanges);
  if (!applied.success) {
    return { action: 'retry', reason: 'apply failed', retryCount: retryCount + 1 };
  }

  // Re-run verification.
  const verified = await verify(claim.workingBranch, env);
  if (verified.success) {
    return { action: 'merge', reason: 'verification passed' };
  }
  if (verified.reason === 'verifier not implemented') {
    return { action: 'block', reason: 'verification not implemented' };
  }

  // Verification failed; return to needs-work with the next reviewer's feedback.
  const nextReview = claim.reviews && claim.reviews[(retryCount + 1) % claim.reviews.length];
  return {
    action: 'retry',
    reason: 'verification failed',
    retryCount: retryCount + 1,
    feedback: nextReview?.feedback,
  };
}

// Placeholder for applying suggested changes. In a real implementation this
// would use the node's atomizer or diff-applier.
async function applySuggestedChanges(branch, changes) {
  // TODO: implement using node's working directory and atomizer.
  // A stub must never report success.
  return { success: false, reason: 'apply not implemented' };
}

// Placeholder for running verification. In a real implementation this would
// invoke the verifier on the working branch.
async function runVerification(branch, env) {
  // TODO: implement using node's verifier.
  // A stub must never report success.
  return { success: false, reason: 'verifier not implemented' };
}

module.exports = {
  handleNeedsWork,
  MAX_RETRIES,
};
