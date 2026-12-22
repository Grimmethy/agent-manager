/**
 * pre-validation.js
 *
 * Pre-drafting grounding check. A draft whose file paths do not exist in the repository
 * is regenerated with the real repository paths supplied as grounding context, up to
 * MAX_PRE_VALIDATION_RETRIES times. If fabricated paths remain after the last retry the
 * draft is blocked with a diagnostic naming the fabricated path. A draft with fabricated
 * paths is never returned with status 'ok'.
 *
 * The regeneration itself is injected by the caller as `regenerate`, so this module does
 * not choose a model and does not call the local client directly.
 *
 * Task metadata written here: preValidationRetries (number), lastFabricatedPath (string).
 */

const { validateDraftPaths } = require('../path-validator.js');

const MAX_PRE_VALIDATION_RETRIES = 2;

async function preValidateDraft({ task, draft, repoRoot, regenerate }) {
  if (!task || typeof task !== 'object') throw new TypeError('preValidateDraft: task is required');
  if (typeof regenerate !== 'function') throw new TypeError('preValidateDraft: regenerate must be a function');
  if (!task.metadata || typeof task.metadata !== 'object') task.metadata = {};
  const meta = task.metadata;
  if (typeof meta.preValidationRetries !== 'number') meta.preValidationRetries = 0;

  let current = typeof draft === 'string' ? draft : '';
  for (;;) {
    const check = validateDraftPaths(current, repoRoot);
    if (check.fabricated.length === 0) {
      return { status: 'ok', draft: current, retries: meta.preValidationRetries };
    }

    const fabricatedPath = check.fabricated[0];
    meta.lastFabricatedPath = fabricatedPath;

    if (meta.preValidationRetries >= MAX_PRE_VALIDATION_RETRIES) {
      const reason = `ungrounded draft: fabricated file path -- pre-validation: ${check.fabricated.join(', ')} not found in repository after ${meta.preValidationRetries} retries (last fabricated path: ${fabricatedPath})`;
      return { status: 'blocked', blockedReason: reason, retries: meta.preValidationRetries, fabricated: check.fabricated };
    }

    meta.preValidationRetries += 1;
    const regenerated = await regenerate({
      draft: current,
      fabricated: check.fabricated,
      grounding: check.valid.slice(),
      attempt: meta.preValidationRetries,
    });
    current = typeof regenerated === 'string' ? regenerated : '';
  }
}

module.exports = { preValidateDraft, MAX_PRE_VALIDATION_RETRIES };
