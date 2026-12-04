'use strict';

// True when this machine is a node that runs no pipeline: AGENT_MANAGER_NODE_ID is set (a real node id, not empty and not '0') AND
// AGENT_MANAGER_CODE_RESTART_PIPELINE is exactly 'off'. Both are needed on purpose: wok has no node id, so it always restarts its
// pipeline, and a node never skips the pipeline restart by accident. finishDrain then skips only the launch.sh step; the unit restarts still run.

function checkNoPipeline({ env = process.env } = {}) {
  const nodeId = env.AGENT_MANAGER_NODE_ID;
  if (nodeId == null || String(nodeId).trim() === '' || String(nodeId).trim() === '0') return false;
  return String(env.AGENT_MANAGER_CODE_RESTART_PIPELINE == null ? '' : env.AGENT_MANAGER_CODE_RESTART_PIPELINE).trim() === 'off';
}

module.exports = { checkNoPipeline };
