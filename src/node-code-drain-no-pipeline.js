'use strict';

// No-pipeline gate for node code drain. Returns true when this process is running on a node
// (AGENT_MANAGER_NODE_ID is set) AND the pipeline launcher is disabled (AGENT_MANAGER_CODE_RESTART_PIPELINE=off).
// When true, finishDrain skips launch.sh, audits the step as 'skipped', and reports 'restarted'
// so the node is not left paused waiting for a launcher that will never run.

const { isPidAlive } = require('./pid-check.js');

function checkNoPipeline({ env = process.env } = {}) {
  const nodeId = env.AGENT_MANAGER_NODE_ID;
  if (nodeId == null || nodeId === '' || nodeId === '0') return false;
  const pipeline = env.AGENT_MANAGER_CODE_RESTART_PIPELINE;
  if (pipeline === 'off') return true;
  if (pipeline === '1' || pipeline === 'true' || pipeline === 'on') return false;
  return false;
}

module.exports = { checkNoPipeline };
