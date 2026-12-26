'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const logLib = require('../src/developer-case-log.js');
const route = require('../src/developer-case-route.js');

// Stubs logDeveloperCase: records each entry and writes nothing to disk. The real function is restored afterwards.
function withLogStub(fn) {
  const real = logLib.logDeveloperCase;
  const calls = [];
  logLib.logDeveloperCase = (entry) => { calls.push(entry); return true; };
  try {
    return fn(calls);
  } finally {
    logLib.logDeveloperCase = real;
  }
}

test('length-tool-call-suspected routes to developer, not mechanical-retry', () => {
  const r = route.routeFailure({ endClass: 'length-tool-call-suspected', taskId: 'HUB0001', featureId: 'F1', attempt: 1 });
  assert.equal(r.action, 'developer');
  assert.equal(r.causeClass, 'context-cut-off');
  assert.notEqual(r.action, 'mechanical-retry');
});

test('length-tool-call-suspected with a timeout failureKind still routes to developer', () => {
  const r = route.routeFailure({ endClass: 'length-tool-call-suspected', failureKind: route.WALL_CLOCK_KIND, taskId: 'HUB0001', attempt: 1 });
  assert.equal(r.action, 'developer');
});

test('plain length turn with a timeout failureKind routes to developer', () => {
  const r = route.routeFailure({ endClass: 'length', failureKind: route.WALL_CLOCK_KIND, taskId: 'HUB0002', attempt: 1 });
  assert.equal(r.action, 'developer');
  assert.equal(r.causeClass, 'context-cut-off');
});

test('mechanical timeout with a non-length endClass routes to mechanical-retry', () => {
  for (const endClass of ['tool-calls', 'unknown', 'other']) {
    const r = route.routeFailure({ endClass, failureKind: route.WALL_CLOCK_KIND, taskId: 'HUB0003', attempt: 1 });
    assert.equal(r.action, 'mechanical-retry', endClass);
  }
});

test('dedup key is taskId|causeClass|attempt', () => {
  const r = route.routeFailure({ endClass: 'length', taskId: 'HUB0042', attempt: 3 });
  assert.equal(r.key, 'HUB0042|context-cut-off|3');
  assert.equal(route.caseKey('HUB0042', 'context-cut-off', 3), r.key);
});

test('keys differ across attempts of one task and across tasks with the same cause', () => {
  const a = route.routeFailure({ endClass: 'length', taskId: 'T1', attempt: 1 });
  const b = route.routeFailure({ endClass: 'length', taskId: 'T1', attempt: 2 });
  const c = route.routeFailure({ endClass: 'length', taskId: 'T2', attempt: 1 });
  assert.notEqual(a.key, b.key);
  assert.notEqual(a.key, c.key);
});

test('routeFailure itself never logs', () => withLogStub((calls) => {
  route.routeFailure({ endClass: 'length', taskId: 'T1', attempt: 1 });
  assert.equal(calls.length, 0);
}));

test('each action arm logs exactly once through the stubbed logger', () => withLogStub((calls) => {
  const cases = [
    ['developer', { endClass: 'length', taskId: 'T1', featureId: 'F', attempt: 1 }],
    ['mechanical-retry', { endClass: 'tool-calls', failureKind: 'timeout', taskId: 'T2', featureId: 'F', attempt: 1 }],
    ['dedup-link', { endClass: 'tool-calls', failureKind: 'duplicate', taskId: 'T3', featureId: 'F', attempt: 1 }],
    ['archive', { endClass: 'tool-calls', failureKind: 'gave-up', taskId: 'T4', featureId: 'F', attempt: 1 }],
    ['send-back', { endClass: 'stop', taskId: 'T5', featureId: 'F', attempt: 1 }],
    ['pass-up', { endClass: 'other', taskId: 'T6', featureId: 'F', attempt: 1 }],
  ];
  for (const [action, input] of cases) {
    calls.length = 0;
    const r = route.routeAndLog(input);
    assert.equal(r.action, action);
    assert.equal(calls.length, 1, action);
    assert.equal(calls[0].action, action);
    assert.equal(calls[0].taskId, input.taskId);
  }
}));
