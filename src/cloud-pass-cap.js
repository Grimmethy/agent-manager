'use strict';

// Cloud pass cap (owner 2026-11-30: cloud token use must come down; running out of tokens turns the cloud lanes off). Measured on the cloud lanes
// since 2026-11-13: 35 of 3,187 tasks were implemented 5 or more times and hold 12% of all orient + implement input; the worst had 43 implement passes
// (7.5M input tokens on one hub piece). A CLOUD lane therefore stops taking a task that has already had `cap` implement passes without a merged result.
//
// It is a claim-time rule (src/next-claimable-task.js pickClaimableTasks): the task stays where it is and a LOCAL lane can still take it. Local lanes
// are not restricted in any way, big tasks are not kept off cloud lanes, and nothing lowers a lane's claim rate. Pure: no I/O, no timers.
// Reset (owner 2026-12-23): a fresh start clears the count. A fresh start is the newest history entry whose stage is 'needs-clarification-cause-fixed' or
// 'needs-clarification-resolved' (written by python/dashboard/routes/task.py and src/chat-task-requeue.js), except a 'needs-clarification-cause-fixed' whose detail
// contains 're-grounded by the overseer after' (a bulk note that names no fix). Only implement passes that started after the latest fresh start count. A pass with
// no readable time counts, and a history entry with no readable time is ignored. With no fresh start the count is every implement pass, as before.
// A pass's time is attempt.at, or attempt.finishedAt when at is missing. draftAttempts and history are only read, never changed.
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

// Time of a pass or history entry in ms, or null when unreadable. A number or a parseable date string counts.
function readTime(value) {
  if (value === undefined || value === null || value === '') return null;
  const t = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(t) ? t : null;
}

// A pass's time: attempt.at, or attempt.finishedAt when at is missing.
function passTime(attempt) {
  return readTime(attempt.at !== undefined && attempt.at !== null ? attempt.at : attempt.finishedAt);
}

const FRESH_STAGES = ['needs-clarification-cause-fixed', 'needs-clarification-resolved', 'amended'];
const BULK_NOTE = 're-grounded by the overseer after';

// The time of the newest real fresh start in task.history, or null when there is none. Entries with no readable time are ignored.
function latestFreshStart(task) {
  if (!task || !Array.isArray(task.history)) return null;
  let latest = null;
  for (const ev of task.history) {
    if (!ev || typeof ev !== 'object' || !FRESH_STAGES.includes(ev.stage)) continue;
    if (ev.stage === 'needs-clarification-cause-fixed' && typeof ev.detail === 'string' && ev.detail.includes(BULK_NOTE)) continue;
    const t = readTime(ev.at);
    if (t !== null && (latest === null || t > latest)) latest = t;
  }
  return latest;
}

// Implement passes that started after the latest fresh start (every implement pass when there is none). A pass with no readable time counts.
function countImplementPasses(task) {
  if (!task || !Array.isArray(task.draftAttempts)) return 0;
  const since = latestFreshStart(task);
  return task.draftAttempts.filter((a) => {
    if (!reachedImplement(a)) return false;
    if (since === null) return true;
    const t = passTime(a);
    return t === null || t > since;
  }).length;
}

// -> { over, passes, cap }. over is true only for a cloud lane (lane.cloud === true) with the cap on and passes >= cap.
function overCap({ task, lane, env }) {
  const cap = parseCap(env);
  const passes = countImplementPasses(task);
  if (cap === 0) return { over: false, passes, cap: 0 };
  return { over: !!(lane && lane.cloud === true) && passes >= cap, passes, cap };
}

module.exports = { overCap, countImplementPasses, parseCap, latestFreshStart, ENV_VAR, DEFAULT_CAP };
