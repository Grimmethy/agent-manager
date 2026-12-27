'use strict';

// Handles one feature-completion event: builds the post-op record once, dispatches it to every
// role in ROLES, and appends one row holding each role's answer. A record-build failure is
// escalated here; a role failure is escalated once, inside dispatchPostOp. It adds no timer,
// interval or repeated check.
const fs = require('fs');
const path = require('path');
const { buildPostOpRecord: defaultBuildPostOpRecord } = require('./record-builder.js');
const { dispatchPostOp: defaultDispatchPostOp } = require('./dispatch.js');
const { escalate: defaultEscalate } = require('./escalation.js');
const { ROLES } = require('./roles.js');

// Default append: one JSON line to instances/post-op.jsonl under AGENT_MANAGER_PIPELINE_DIR.
function defaultAppend(row) {
  const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR;
  if (!pipelineDir) throw new Error('post-op: AGENT_MANAGER_PIPELINE_DIR is not set');
  const instancesDir = path.join(pipelineDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  fs.appendFileSync(path.join(instancesDir, 'post-op.jsonl'), `${JSON.stringify(row)}\n`);
}

function errorText(error) {
  if (error === undefined || error === null) return undefined;
  return error.message || String(error);
}

// deps: { sources, client?, append?, buildPostOpRecord?, dispatchPostOp?, escalate? }.
// sources may be a promise. client defaults to src/local-client.js. append(row) defaults to the jsonl writer.
// Returns the dispatch outcomes, or null when the record cannot be built (nothing is dispatched or appended then).
async function onFeatureCompleted(featureId, deps = {}) {
  const buildRecord = deps.buildPostOpRecord || defaultBuildPostOpRecord;
  const dispatch = deps.dispatchPostOp || defaultDispatchPostOp;
  const escalate = deps.escalate || defaultEscalate;
  const append = deps.append || defaultAppend;
  const client = deps.client || require('../local-client.js');

  let record;
  try {
    const sources = await deps.sources;
    record = buildRecord(featureId, sources);
  } catch (error) {
    escalate({ featureId, stage: 'record-build', role: null, error });
    return null;
  }

  const outcomes = await dispatch(featureId, record, ROLES, client);
  const answers = {};
  for (const role of ROLES) {
    const outcome = outcomes[role];
    answers[role] = { status: outcome.status, answer: outcome.answer, error: errorText(outcome.error) };
  }
  append({ at: new Date().toISOString(), featureId, record, answers });
  return outcomes;
}

module.exports = { onFeatureCompleted };
