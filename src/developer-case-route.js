'use strict';

// Developer-case router (step 2 of 8 of the developer-case chain). routeFailure is pure: it maps one ended developer turn to one action, with no timers and no I/O.
// routeAndLog runs that mapping and writes exactly one entry per routed case through logDeveloperCase (src/developer-case-log.js), in the arm for its action.
// No producer of a timeout failureKind exists in src yet. WALL_CLOCK_KIND is the failureKind name the router compares against; the mechanical-retry arm stays inert until a producer emits it.
// endClass is checked first, so a wall-clock timeout that arrives with a length* endClass is never sent to mechanical-retry.

const logLib = require('./developer-case-log.js');

const WALL_CLOCK_KIND = 'timeout';
const LENGTH_CLASSES = new Set(['length', 'length-tool-call-suspected']);
const CONTEXT_CUT_OFF = 'context-cut-off';

function caseKey(taskId, causeClass, attempt) {
  return `${taskId}|${causeClass}|${attempt}`;
}

// Pure. Every length* turn is a developer case, whatever failureKind says.
function routeFailure({ endClass, failureKind, taskId, attempt } = {}) {
  let action;
  let causeClass;
  if (LENGTH_CLASSES.has(endClass)) {
    action = 'developer';
    causeClass = CONTEXT_CUT_OFF;
  } else if (failureKind === WALL_CLOCK_KIND) {
    action = 'mechanical-retry';
    causeClass = 'wall-clock';
  } else if (failureKind === 'duplicate') {
    action = 'dedup-link';
    causeClass = 'duplicate-failure';
  } else if (failureKind === 'gave-up') {
    action = 'archive';
    causeClass = 'gave-up';
  } else if (endClass === 'stop') {
    action = 'send-back';
    causeClass = 'stopped-early';
  } else {
    action = 'pass-up';
    causeClass = 'unrecognised';
  }
  return { action, causeClass, key: caseKey(taskId, causeClass, attempt) };
}

// Routes the case and logs it once, in the arm for its action. Returns the routing result whether or not the append worked (logDeveloperCase never throws).
function routeAndLog(input = {}, { level = 'feature-developer', pipelineDir } = {}) {
  const route = routeFailure(input);
  const entry = {
    type: 'developer-case',
    taskId: input.taskId,
    featureId: input.featureId,
    level,
    causeClass: route.causeClass,
    action: route.action,
  };
  switch (route.action) {
    case 'developer':
      logLib.logDeveloperCase({ ...entry, outcome: 'open' }, pipelineDir);
      break;
    case 'mechanical-retry':
      logLib.logDeveloperCase({ ...entry, outcome: 'open' }, pipelineDir);
      break;
    case 'archive':
      logLib.logDeveloperCase({ ...entry, outcome: 'dismissed' }, pipelineDir);
      break;
    case 'pass-up':
      logLib.logDeveloperCase({ ...entry, outcome: 'open' }, pipelineDir);
      break;
    case 'dedup-link':
      logLib.logDeveloperCase({ ...entry, outcome: 'linked' }, pipelineDir);
      break;
    case 'send-back':
      logLib.logDeveloperCase({ ...entry, outcome: 'open' }, pipelineDir);
      break;
  }
  return route;
}

module.exports = { WALL_CLOCK_KIND, routeFailure, routeAndLog, caseKey };
