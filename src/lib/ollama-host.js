'use strict';

// ollama-host.js -- extracted from src/ollama-http.js ([[hub-task-integration]] node-module decompose).

function hostPauseTarget(urlString, env) {
  try {
    const node = String(env.AGENT_MANAGER_LANE_NODE || '').trim();
    if (!node || !env.AGENT_MANAGER_INSTANCE_ID || !env.OLLAMA_URL) return null;
    if (String(env.AGENT_MANAGER_HOST_PAUSE_STOPS_CALLS || '').trim().toLowerCase() === 'false') return null;
    if (new URL(urlString).origin !== new URL(env.OLLAMA_URL).origin) return null;
    return node;
  } catch (_) {
    return null;
  }
}

module.exports = { hostPauseTarget };
