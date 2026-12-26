'use strict';

// Handles one feature-completion event: builds the post-op record once, dispatches it to every
// role in ROLES, and escalates each failure. It adds no timer, interval or repeated check.
const { buildPostOpRecord: defaultBuildPostOpRecord } = require('./record-builder.js');
const { dispatchPostOp: defaultDispatchPostOp } = require('./dispatch.js');
const { escalate: defaultEscalate } = require('./escalation.js');
const { ROLES } = require('./roles.js');

// deps: { sources, client, buildPostOpRecord?, dispatchPostOp?, escalate? }. Each function defaults to its import.
// Returns the dispatch outcomes, or null when the record cannot be built (nothing is dispatched then).
async function onFeatureCompleted(featureId, deps = {}) {
  const buildRecord = deps.buildPostOpRecord || defaultBuildPostOpRecord;
  const dispatch = deps.dispatchPostOp || defaultDispatchPostOp;
  const escalate = deps.escalate || defaultEscalate;

  let record;
  try {
    record = buildRecord(featureId, deps.sources);
  } catch (error) {
    escalate({ featureId, stage: 'record-build', role: null, error });
    return null;
  }

  const outcomes = await dispatch(featureId, record, ROLES, deps.client);
  for (const role of ROLES) {
    const outcome = outcomes[role];
    if (outcome && outcome.status === 'failed') {
      escalate({ featureId, stage: 'dispatch', role, error: outcome.error });
    }
  }
  return outcomes;
}

module.exports = { onFeatureCompleted };
