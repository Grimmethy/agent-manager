'use strict';

// Developer-case lane end. developerLaneEnd is called once per run from withUsage() in src/local-tool-client.js, after writeTrajectory.
// It routes and logs a FAILED write run (stage 'agentic-write') once, through routeAndLog, using the last turn-end entry of the run.
// Chat, plan and review runs are not routed, and a developer turn (stage 'developer-case') never opens a case.
//
// AGENT_MANAGER_DEVELOPER_TURNS = off | dry-run, read with parseEnumEnv, default off. Any other value means off.
//   off      nothing new runs or is logged.
//   dry-run  a failed write run is routed and logged once through routeAndLog. Nothing else changes.
// Nothing here may break a lane: every path is caught, and the caller ignores the result.

const { parseEnumEnv } = require('./config.js');
const routeLib = require('./developer-case-route.js');

const MODE_ENV = 'AGENT_MANAGER_DEVELOPER_TURNS';
const MODES = ['off', 'dry-run'];
const WRITE_STAGE = 'agentic-write';
const LEVEL_FEATURE = 'feature-developer';
const LENGTH_CLASSES = new Set(['length', 'length-tool-call-suspected']);
const RESOLUTION_RE = /^\s*RESOLUTION:/im;

// True when the finished write run failed: a length end on its last turn, an empty final response, or no RESOLUTION line.
function runFailed(lastTurn, response) {
  if (lastTurn && LENGTH_CLASSES.has(lastTurn.endClass)) return true;
  const text = typeof response === 'string' ? response.trim() : '';
  if (!text) return true;
  return !RESOLUTION_RE.test(text);
}

// Synchronous, never throws. Returns undefined in every case; the only effect is one routeAndLog call for a failed write run in dry-run mode.
function developerLaneEnd(input = {}, deps = {}) {
  try {
    const mode = deps.mode || parseEnumEnv(MODE_ENV, MODES, 'off');
    if (mode !== 'dry-run') return undefined;
    if (!input || input.stage !== WRITE_STAGE) return undefined;
    const turns = Array.isArray(input.turns) ? input.turns : [];
    const lastTurn = turns.length ? turns[turns.length - 1] : null;
    if (!runFailed(lastTurn, input.response)) return undefined;
    const routeFn = deps.routeAndLog || routeLib.routeAndLog;
    routeFn(
      { endClass: lastTurn ? lastTurn.endClass : undefined, taskId: input.taskId, featureId: input.featureId ?? null, attempt: input.attempt || 1 },
      { level: LEVEL_FEATURE, pipelineDir: input.pipelineDir },
    );
    return undefined;
  } catch {
    return undefined;
  }
}

module.exports = { developerLaneEnd, runFailed, MODE_ENV, MODES };
