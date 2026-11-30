'use strict';

// Cloud pass cap: pure probe of whether a cloud lane has exhausted its
// implementation passes. A cloud lane claims tasks up to a bounded number of
// implement runs; once it has that many without producing a merged result, it
// parks new claims rather than spinning the model uselessly.
//
// Env var: AGENT_MANAGER_CLOUD_MAX_IMPLEMENT_PASSES
//   - unset / '' / non-numeric / negative -> default (3)
//   - '0'                                -> cap off
//   - 'off' (case-insensitive)           -> cap off
//   - any other positive number          -> that many as the cap
//
// Pure function: never reads process.env, never uses timers.

const ENV_VAR = 'AGENT_MANAGER_CLOUD_MAX_IMPLEMENT_PASSES';
const DEFAULT_CAP = 3;

// Parse the env var into a numeric cap. 0 or 'off' means the cap is disabled.
function parseCap(env) {
  const raw = env[ENV_VAR];
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_CAP;
  }
  const s = String(raw).toLowerCase().trim();
  if (s === 'off') {
    return 0;
  }
  const n = Number(raw);
  if (Number.isNaN(n) || n < 0) {
    return DEFAULT_CAP;
  }
  if (n === 0) {
    return 0;
  }
  return Math.floor(n);
}

// Count draft attempts that reached an implement pass. A draft attempt
// record carries an `implement` field (set by recordImplement) once the
// non-adhoc implement pass ran. Missing or non-array draftAttempts -> 0.
function countImplementPasses(task) {
  if (!task || !Array.isArray(task.draftAttempts)) {
    return 0;
  }
  return task.draftAttempts.filter((a) => a && a.implement).length;
}

// Returns { over: boolean, passes: number, cap: number }.
//   - cap: parsed cap (0 means disabled)
//   - passes: how many draft attempts reached an implement pass
//   - over: true only when lane.cloud === true, cap > 0, and passes >= cap
function overCap({ task, lane, env }) {
  const cap = parseCap(env);
  const passes = countImplementPasses(task);

  if (cap === 0) {
    return { over: false, passes, cap: 0 };
  }

  const isCloud = lane && lane.cloud === true;
  const over = isCloud && passes >= cap;

  return { over, passes, cap };
}

module.exports = { overCap };
