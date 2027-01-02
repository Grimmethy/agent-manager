'use strict';

// ollama-error.js -- extracted from src/ollama-http.js ([[hub-task-integration]] node-module decompose).

const { logPipelineEvent } = require('../pipeline-history.js');

function log429(outcome, fields) {
  // Best-effort: logPipelineEvent never throws, and a missing pipeline dir just skips the write.
  logPipelineEvent(process.env.AGENT_MANAGER_PIPELINE_DIR, 'ollama-429', { outcome, ...fields });
}

module.exports = { log429 };
