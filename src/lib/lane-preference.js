'use strict';

const LANE_PREFERENCE_GRACE_SECS_DEFAULT = 120;

function lanePreferenceGraceMs(env = process.env) {
  const raw = env.AGENT_MANAGER_LANE_PREFERENCE_GRACE_SECS;
  const secs = raw === undefined || raw === '' ? LANE_PREFERENCE_GRACE_SECS_DEFAULT : Number(raw);
  return Number.isFinite(secs) && secs > 0 ? secs * 1000 : 0;
}

module.exports = { lanePreferenceGraceMs };
