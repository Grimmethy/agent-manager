'use strict';

// Developer-case lane end. developerLaneEnd is called once per run from withUsage() in src/local-tool-client.js, after writeTrajectory.
// Chat, plan and review runs are not routed, and a developer turn (stage 'developer-case') never opens a case.
//
// AGENT_MANAGER_DEVELOPER_TURNS = off | dry-run | on, read with parseEnumEnv, default off. Any other value means off.
//   off      nothing new runs or is logged.
//   dry-run  a failed write run is routed and logged once through routeAndLog. Nothing else changes.
//   on       a failed write run is only remembered (one module variable, no route, no log, no turn). A later write run of the same
//            draft replaces it, and a write run that did not fail clears it. runPendingDeveloperTurn(task), called by main() in
//            src/local-draft.js after the draft's result is written, takes the remembered run and runs its developer case once:
//            enqueue, claim, one developer turn, applyHandoff, release. A throw or null turn moves the case up
//            (feature-developer, general-developer, design-gap). design-gap is only logged. Nothing here archives on its own.
// Nothing here may break a lane: every path is caught, and the caller ignores the result.

const { parseEnumEnv } = require('./config.js');
const routeLib = require('./developer-case-route.js');
const logLib = require('./developer-case-log.js');
const { createDeveloperCaseQueue } = require('./developer-case-queue.js');

const MODE_ENV = 'AGENT_MANAGER_DEVELOPER_TURNS';
const MODES = ['off', 'dry-run', 'on'];
const WRITE_STAGE = 'agentic-write';
const LEVEL_FEATURE = 'feature-developer';
const LEVEL_GENERAL = 'general-developer';
const LEVEL_DESIGN_GAP = 'design-gap';
const LENGTH_CLASSES = new Set(['length', 'length-tool-call-suspected']);
const RESOLUTION_RE = /^\s*RESOLUTION:/im;

// Mode on only: the failed write run of the current draft, waiting for runPendingDeveloperTurn. Null when there is none.
let pendingRun = null;

// True when the finished write run failed: a length end on its last turn, an empty final response, or no RESOLUTION line.
function runFailed(lastTurn, response) {
  if (lastTurn && LENGTH_CLASSES.has(lastTurn.endClass)) return true;
  const text = typeof response === 'string' ? response.trim() : '';
  if (!text) return true;
  return !RESOLUTION_RE.test(text);
}

function modeOf(deps) {
  return deps.mode || parseEnumEnv(MODE_ENV, MODES, 'off');
}

// Synchronous, never throws. Returns undefined in every case.
// dry-run: routes and logs a failed write run once. on: remembers a failed write run, or clears the remembered one when the write run did not fail.
function developerLaneEnd(input = {}, deps = {}) {
  try {
    const mode = modeOf(deps);
    if (mode !== 'dry-run' && mode !== 'on') return undefined;
    if (!input || input.stage !== WRITE_STAGE) return undefined;
    const turns = Array.isArray(input.turns) ? input.turns : [];
    const lastTurn = turns.length ? turns[turns.length - 1] : null;
    const failed = runFailed(lastTurn, input.response);
    const endClass = lastTurn ? lastTurn.endClass : undefined;
    const featureId = input.featureId ?? null;
    const attempt = input.attempt || 1;
    if (mode === 'on') {
      pendingRun = failed ? { taskId: input.taskId, featureId, attempt, endClass, pipelineDir: input.pipelineDir } : null;
      return undefined;
    }
    if (!failed) return undefined;
    const routeFn = deps.routeAndLog || routeLib.routeAndLog;
    routeFn(
      { endClass, taskId: input.taskId, featureId, attempt },
      { level: LEVEL_FEATURE, pipelineDir: input.pipelineDir },
    );
    return undefined;
  } catch {
    return undefined;
  }
}

// The first path in the draft's promptContext.files (a string, an array of strings, or objects with a path field). Null when there is none.
function firstModule(task) {
  const files = task && task.promptContext ? task.promptContext.files : undefined;
  let first = null;
  if (Array.isArray(files)) first = files[0];
  else if (typeof files === 'string') first = files.split(',')[0];
  if (first && typeof first === 'object') first = first.path;
  const s = typeof first === 'string' ? first.trim() : '';
  return s || null;
}

// One level up. A feature case goes to general-developer only when it has a module; every other move ends at design-gap.
function nextLevel(level, moduleName) {
  if (level === LEVEL_FEATURE && moduleName) return LEVEL_GENERAL;
  return LEVEL_DESIGN_GAP;
}

// Takes the remembered run (clearing it first, so this runs once per draft) and runs its developer case.
// Returns undefined in every case and never throws. Each attempt is one enqueue, one claimNext, one runDeveloperTurn and,
// when the turn gives a handoff, one applyHandoff; release runs once per claim in finally.
async function runPendingDeveloperTurn(task, deps = {}) {
  const run = pendingRun;
  pendingRun = null;
  if (!run) return undefined;
  const logFn = deps.logDeveloperCase || logLib.logDeveloperCase;
  const pipelineDir = run.pipelineDir;
  let base = { type: 'developer-case', taskId: run.taskId, featureId: null, causeClass: 'unrecognised' };
  try {
    if (modeOf(deps) !== 'on') return undefined;
    const t = task && typeof task === 'object' ? task : {};
    const featureId = typeof t.featureSlug === 'string' && t.featureSlug.trim() ? t.featureSlug : null;
    const moduleName = firstModule(t);
    const startLevel = featureId ? LEVEL_FEATURE : (moduleName ? LEVEL_GENERAL : LEVEL_DESIGN_GAP);
    const routeFn = deps.routeAndLog || routeLib.routeAndLog;
    const route = routeFn(
      { endClass: run.endClass, taskId: run.taskId, featureId, attempt: run.attempt },
      { level: startLevel, pipelineDir },
    );
    base = { type: 'developer-case', taskId: run.taskId, featureId, causeClass: (route && route.causeClass) || 'unrecognised' };
    if (startLevel === LEVEL_DESIGN_GAP) {
      logFn({ ...base, level: LEVEL_DESIGN_GAP, action: 'pass-up', outcome: 'design-gap' }, pipelineDir);
      return undefined;
    }
    const queue = (deps.createDeveloperCaseQueue || createDeveloperCaseQueue)();
    const turn = deps.runDeveloperTurn || require('./developer-turn.js').runDeveloperTurn;
    const apply = deps.applyHandoff || require('./developer-case-apply.js').applyHandoff;
    let level = startLevel;
    while (level !== LEVEL_DESIGN_GAP) {
      const caseInput = { taskId: run.taskId, featureId, module: moduleName, causeClass: base.causeClass, attempt: run.attempt, level };
      let claim = null;
      try {
        queue.enqueue(caseInput);
        claim = queue.claimNext();
        if (!claim) return undefined;
        let handoff = null;
        try {
          handoff = await turn({ caseInput, level });
        } catch {
          handoff = null;
          logFn({ ...base, level, action: 'pass-up', outcome: 'turn-threw' }, pipelineDir);
        }
        if (handoff) {
          // applyHandoff logs its own refusals; a throw here is logged once and ends the case.
          try {
            const res = await apply(handoff, caseInput, { pipelineDir });
            if (res && res.ok === false) logFn({ ...base, level, action: 'pass-up', outcome: 'apply-refused' }, pipelineDir);
          } catch {
            logFn({ ...base, level, action: 'pass-up', outcome: 'apply-threw' }, pipelineDir);
          }
          return undefined;
        }
      } finally {
        if (claim) queue.release(claim);
      }
      level = nextLevel(level, moduleName);
    }
    logFn({ ...base, level: LEVEL_DESIGN_GAP, action: 'pass-up', outcome: 'design-gap' }, pipelineDir);
    return undefined;
  } catch {
    try { logFn({ type: 'developer-case', taskId: run.taskId, action: 'pass-up', outcome: 'lane-error' }, pipelineDir); } catch { /* best-effort */ }
    return undefined;
  }
}

module.exports = { developerLaneEnd, runPendingDeveloperTurn, runFailed, MODE_ENV, MODES };
