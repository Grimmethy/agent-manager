'use strict';

/**
 * Pure lane reconcile: compute what lanes need to start/stop/skip.
 *
 * @param {object} opts
 * @param {object[]} opts.desiredLanes - lanes from getLanes() + reviewerLanes()
 * @param {object} opts.liveSet - { liveLanes: Set<string> } of currently running lanes
 * @param {object} opts.env - environment object (for kill switch check), MUST NOT default to process.env
 * @returns {{ actions: object[], audit: string[] }} actions and audit lines
 */
function reconcileLanes(opts) {
  const { desiredLanes, liveSet, env } = opts || {};

  // Validate inputs
  if (!Array.isArray(desiredLanes)) {
    return {
      actions: [],
      audit: ['reconcile failed closed: desiredLanes is not an array']
    };
  }

  if (!liveSet || !liveSet.liveLanes || !(liveSet.liveLanes instanceof Set)) {
    return {
      actions: [],
      audit: ['reconcile failed closed: liveSet.liveLanes is not a Set']
    };
  }

  // Check kill switch (must produce audit line even when disabled)
  if (env && env.AGENT_MANAGER_LANE_HOTPLUG === 'off') {
    return {
      actions: [],
      audit: ['reconcile killed by hotplug switch']
    };
  }

  const actions = [];
  const audit = [];

  // Find host lane (the one with local: true)
  const hostLane = desiredLanes.find(l => l.local === true);
  const hostLaneId = hostLane ? hostLane.id : null;

  // Build desired lane set (excluding disabled lanes), including reviewer daemons
  const desiredSet = new Set();
  for (const lane of desiredLanes) {
    if (lane.enabled === false) continue;
    desiredSet.add(lane.id);
    // If lane has reviewer, add the reviewer daemon to desired set
    if (lane.reviewer) {
      desiredSet.add(`reviewer-${lane.gpu}`);
    }
  }

  // Process each desired lane
  for (const lane of desiredLanes) {
    if (lane.enabled === false) continue;

    // Skip host lane (always live)
    if (lane.id === hostLaneId) {
      audit.push(`lane ${lane.id}: host lane, always live`);
      continue;
    }

    // Check if lane is already live
    if (liveSet.liveLanes.has(lane.id)) {
      audit.push(`lane ${lane.id}: already live`);
      continue;
    }

    // Start the lane
    actions.push({
      type: 'start',
      lane: lane.id,
      gpu: lane.gpu,
      reviewer: lane.reviewer
    });
    audit.push(`lane ${lane.id}: start`);

    // If lane has reviewer, also start reviewer daemon
    if (lane.reviewer) {
      const reviewerId = `reviewer-${lane.gpu}`;
      if (liveSet.liveLanes.has(reviewerId)) {
        audit.push(`reviewer ${reviewerId}: already live`);
      } else {
        actions.push({
          type: 'start',
          lane: reviewerId,
          reason: 'reviewer daemon'
        });
        audit.push(`reviewer ${reviewerId}: start`);
      }
    }
  }

  // Stop lanes that are live but not in desired set (except host)
  for (const laneId of liveSet.liveLanes) {
    if (!desiredSet.has(laneId)) {
      // Skip host lane
      if (laneId === hostLaneId) {
        audit.push(`lane ${laneId}: host lane, protected from stop`);
        continue;
      }

      actions.push({
        type: 'stop',
        lane: laneId
      });
      audit.push(`lane ${laneId}: stop`);

      // Also stop reviewer daemon if it exists
      const reviewerId = `reviewer-${laneId.replace('worker-', '')}`;
      if (liveSet.liveLanes.has(reviewerId)) {
        actions.push({
          type: 'stop',
          lane: reviewerId
        });
        audit.push(`reviewer ${reviewerId}: stop`);
      }
    }
  }

  return { actions, audit };
}

module.exports = { reconcileLanes };
