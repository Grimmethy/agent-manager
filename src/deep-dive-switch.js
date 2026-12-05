'use strict';

// Deep-dive switch. Owner decision 2026-12-05: deep dives stop entirely. A deep dive studied an external GitHub repo as a step of project search; repositories are
// now searched BEFORE a feature is built (Feature Forge prior-art search), and the backlog of about 400 queued deep dives was dead weight that also crowded the
// dispatch queue. The deep_dive source therefore generates nothing unless AGENT_MANAGER_DEEP_DIVE_ENABLED is true (or 1, on, yes). Pure; never throws.
function deepDiveEnabled(env = process.env) {
  try {
    return /^(true|1|on|yes)$/i.test(String((env && env.AGENT_MANAGER_DEEP_DIVE_ENABLED) === undefined ? '' : env.AGENT_MANAGER_DEEP_DIVE_ENABLED).trim());
  } catch {
    return false;
  }
}

module.exports = { deepDiveEnabled };
