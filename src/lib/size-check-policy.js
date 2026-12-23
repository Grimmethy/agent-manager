'use strict';

// Decides whether the preliminary size check runs for a given model.
// Pure function: no I/O, no state, never throws.
//
// Env:
//   AGENT_MANAGER_PRELIMINARY_DECOMPOSE  -- 'false' disables the check for all lanes.
//   AGENT_MANAGER_SIZE_CHECK_SKIP_MODEL_PREFIX -- model-id prefix that skips the check
//     (default 'claude-haiku'). An empty value falls back to the default.

const DEFAULT_SKIP_MODEL_PREFIX = 'claude-haiku';

function decideSizeCheck(model, env = process.env) {
  const e = env || {};
  if (e.AGENT_MANAGER_PRELIMINARY_DECOMPOSE === 'false') {
    return { run: false, reason: 'global-off' };
  }
  const prefix = e.AGENT_MANAGER_SIZE_CHECK_SKIP_MODEL_PREFIX || DEFAULT_SKIP_MODEL_PREFIX;
  if (typeof model === 'string' && model !== '' && model.startsWith(prefix)) {
    return { run: false, reason: 'haiku-model' };
  }
  return { run: true, reason: null };
}

module.exports = { decideSizeCheck };
