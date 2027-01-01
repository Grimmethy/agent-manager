'use strict';

// ollama-lease.js -- extracted from src/ollama-http.js ([[hub-task-integration]] node-module decompose).

function defaultLeaseClass(env = process.env) {
  return env.AGENT_MANAGER_PRIORITY_HOLDER ? 'interactive' : (env.AGENT_MANAGER_LEASE_CLASS || 'direct');
}

function needsGpuLease(bodyObj) {
  return !/^claude[-:]/i.test(String((bodyObj && bodyObj.model) || ''));
}

module.exports = { defaultLeaseClass, needsGpuLease };
