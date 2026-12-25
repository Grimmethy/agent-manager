'use strict';

// One last attempt on the biggest lane before a decompose plan that review rejected too often is parked (chain step 4 of the decomposition-rejected fix).
// reject-retry-check.js calls strongerTierAvoid at the retry cap: the answer is the avoidLanes list that leaves only the biggest lanes to claim the redraft, or null
// when there is nothing stronger to try (the attempt was already made, lane avoidance is off, fewer than two tiers are known). The claim loop's laneAvoided already
// guarantees an avoided task is never stranded: it is only skipped while another live lane that may claim it exists (premium-rotation.js).
const { laneAvoidanceEnabled } = require('../premium-rotation.js');

const tierOf = (lane) => (lane && typeof lane.tier === 'number' && Number.isFinite(lane.tier) ? lane.tier : null);

// -> array of lane ids for task.avoidLanes, or null. Pure: does not change the task.
function strongerTierAvoid(task, lanes, env = process.env) {
  if (!task || task.strongerTierTried || !laneAvoidanceEnabled(env) || !Array.isArray(lanes)) return null;
  const known = lanes.filter((l) => l && typeof l.id === 'string' && tierOf(l) != null);
  const top = Math.max(...known.map(tierOf));
  const smaller = known.filter((l) => tierOf(l) < top).map((l) => l.id);
  if (!known.length || !smaller.length) return null;
  const existing = Array.isArray(task.avoidLanes) ? task.avoidLanes : [];
  return [...new Set([...existing, ...smaller])];
}

module.exports = { strongerTierAvoid };
