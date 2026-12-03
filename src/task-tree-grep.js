// tokenInTaskTree: read-only helper. Resolves true if a token exists in a
// task's tree (hub ref for stacked tasks, default checkout otherwise).
// Never writes to git.
//
// NOT YET MIGRATED: grep_codebase (HUB1147) and the stale-premise guard
// (HUB1149) are not yet migrated to this module.

const { getConfig } = require('./config.js');
const { resolveGroundingRef, grepAtRef } = require('./stacked-grounding.js');
const { grepCodebase } = require('./grep-codebase-tool.js');

/**
 * Resolves true if `token` appears in the task's tree, false if absent.
 * Stacked tasks (non-null grounding ref) are searched at the hub ref via
 * grepAtRef; all others search the default checkout across the allowed dirs.
 * Lookup errors propagate as rejections; no try/catch swallows them.
 * @param {object} task
 * @param {string} token non-empty literal (fixed-string match, no regex)
 * @returns {Promise<boolean>}
 */
async function tokenInTaskTree(task, token) {
  if (typeof token !== 'string' || token.length === 0) {
    throw new TypeError('tokenInTaskTree: token must be a non-empty string');
  }
  const { repoRoot, grepAllowedDirs } = getConfig();
  if (!repoRoot) {
    throw new Error('tokenInTaskTree: repo root is not configured');
  }

  const ref = await resolveGroundingRef(task, repoRoot);
  if (ref !== null && ref !== undefined) {
    const out = await grepAtRef(repoRoot, ref, token, null);
    return typeof out === 'string' && out !== '';
  }

  for (const dir of grepAllowedDirs) {
    const raw = await grepCodebase({ query: token, dir });
    if (raw && !Array.isArray(raw) && raw.error) {
      throw new Error(`tokenInTaskTree: ${raw.error}`);
    }
    if (Array.isArray(raw) && raw.length > 0) return true;
  }
  return false;
}

module.exports = { tokenInTaskTree };
