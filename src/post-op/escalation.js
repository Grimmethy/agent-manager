'use strict';

// Records a post-op case (a failed role dispatch, or a failed record build) together with the
// attached error object. Recording only: no one is notified here, a person reads the log.
// If the sink fails, the error is re-thrown -- a case that cannot be recorded must not vanish silently.
const { logPipelineEvent } = require('../pipeline-history.js');

function serializeError(error) {
  if (!error || typeof error !== 'object') return { message: String(error) };
  return { name: error.name, message: error.message, stack: error.stack };
}

function defaultSink(record) {
  const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR || process.env.AGENT_MANAGER_REPO_ROOT;
  logPipelineEvent(pipelineDir, 'post-op-escalation', { ...record, error: serializeError(record.error) });
}

let sink = defaultSink;

// Test seam: replace the sink. Pass nothing (or null) to restore the default.
function setEscalationSink(fn) {
  sink = typeof fn === 'function' ? fn : defaultSink;
}

// caseInfo: { featureId, stage, role, error }
function escalate(caseInfo) {
  const record = { recordedAt: new Date().toISOString(), ...caseInfo };
  sink(record);
  return record;
}

module.exports = { escalate, setEscalationSink };
