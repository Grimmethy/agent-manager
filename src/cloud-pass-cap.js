'use strict';

// Cloud pass cap (owner 2026-11-30: cloud token use must come down; running out of tokens turns the cloud lanes off). Measured on the cloud lanes
// since 2026-11-13: 35 of 3,187 tasks were implemented 5 or more times and hold 12% of all orient + implement input; the worst had 43 implement passes
// (7.5M input tokens on one hub piece). A CLOUD lane therefore stops taking a task that has already had `cap` implement passes without a merged result.
//
// It is a claim-time rule (src/next-claimable-task.js pickClaimableTasks): the task stays where it is and a LOCAL lane can still take it. Local lanes
// are not restricted in any way, big tasks are not kept off cloud lanes, and nothing lowers a lane's claim rate. Pure: no I/O, no timers.
//
// Setting AGENT_MANAGER_CLOUD_MAX_IMPLEMENT_PASSES: unset, empty, not a number or negative -> 3; 0 or 'off' -> no cap; another number -> that cap.
// (The parsing follows the module the lane built for hub HUB1021; the pass count is different: that one counted only attempt.implement, which the
// adhoc ladder never sets, so an adhoc task always counted 0.)

const ENV_VAR = 'AGENT_MANAGER_CLOUD_MAX_IMPLEMENT_PASSES';
const DEFAULT_CAP = 3;

function parseCap(env) {
  const raw = env ? env[ENV_VAR] : undefined;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_CAP;
  const s = String(raw).trim().toLowerCase();
  if (s === 'off') return 0;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_CAP;
  return Math.floor(n);
}

// An attempt reached an implement pass when the standard path recorded `implement` or the adhoc ladder recorded at least one tier
// (src/draft-attempt-record.js: recordImplement, recordTier). Collapsed older records keep `tiers`, so they still count. Any lane counts.
function reachedImplement(attempt) {
  if (!attempt || typeof attempt !== 'object') return false;
  if (attempt.implement) return true;
  return Array.isArray(attempt.tiers) && attempt.tiers.length > 0;
}

function countImplementPasses(task) {
  if (!task || !Array.isArray(task.draftAttempts)) return 0;
  return task.draftAttempts.filter(reachedImplement).length;
}

// -> { over, passes, cap }. over is true only for a cloud lane (lane.cloud === true) with the cap on and passes >= cap.
function overCap({ task, lane, env }) {
  const cap = parseCap(env);
  const passes = countImplementPasses(task);
  if (cap === 0) return { over: false, passes, cap: 0 };
  return { over: !!(lane && lane.cloud === true) && passes >= cap, passes, cap };
}

module.exports = { overCap, countImplementPasses, parseCap, ENV_VAR, DEFAULT_CAP };
