'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifySession } = require('./infra-fault-detector.js');

function rec(overrides = {}) {
  return {
    toolSessionTelemetry: {
      toolsEnabled: true,
      toolClientInitialized: true,
      toolCallCount: 3,
      toolResultCount: 3,
      toolFailureReason: null,
      ...overrides,
    },
  };
}

test('worker-infra-fault: tools on, client up, zero results', () => {
  const r = rec({ toolCallCount: 2, toolResultCount: 0, toolFailureReason: 'no-tool-results' });
  assert.equal(classifySession(r), 'worker-infra-fault');
});

test('normal: tools on, client up, results returned', () => {
  assert.equal(classifySession(rec()), 'normal');
});

test('tools-disabled-intentional: toolsEnabled false', () => {
  const r = rec({ toolsEnabled: false, toolClientInitialized: false, toolCallCount: 0, toolResultCount: 0 });
  assert.equal(classifySession(r), 'tools-disabled-intentional');
});

test('contradictory: toolsEnabled false with calls and zero results -> tools-disabled-intentional (rule order)', () => {
  const r = rec({ toolsEnabled: false, toolCallCount: 2, toolResultCount: 0 });
  assert.equal(classifySession(r), 'tools-disabled-intentional');
});

test('open decision pinned: toolsEnabled true, client NOT initialized, zero results -> normal (literal AND)', () => {
  const r = rec({ toolClientInitialized: false, toolCallCount: 1, toolResultCount: 0 });
  assert.equal(classifySession(r), 'normal');
});

test('TypeError: record is null', () => {
  assert.throws(() => classifySession(null), TypeError);
});

test('TypeError: toolSessionTelemetry missing', () => {
  assert.throws(() => classifySession({}), TypeError);
});

test('TypeError: toolsEnabled is a string', () => {
  assert.throws(() => classifySession(rec({ toolsEnabled: 'true' })), /toolsEnabled/);
});

test('TypeError: toolClientInitialized missing', () => {
  const r = rec();
  delete r.toolSessionTelemetry.toolClientInitialized;
  assert.throws(() => classifySession(r), /toolClientInitialized/);
});

test('tagWorkerInfraFault: worker-infra-fault tags the record and keeps it off the retry budget', () => {
  const { tagWorkerInfraFault } = require('./tool-loop-audit.js');
  const r = rec({ toolCallCount: 0, toolResultCount: 0, toolFailureReason: 'no-tool-results' });
  assert.equal(tagWorkerInfraFault(r, classifySession), 'worker-infra-fault');
  assert.equal(r.blockerType, 'worker-infra-fault');
  assert.equal(r.blockerTag, 'BLOCKER-TYPE=worker-infra-fault');
  assert.equal(r.countsAgainstRetryBudget, false);
  assert.equal(r.workerHealthAlert.kind, 'worker-infra-fault');
  assert.equal(r.workerHealthAlert.toolFailureReason, 'no-tool-results');
});

test('tagWorkerInfraFault: normal and tools-disabled records are left untagged', () => {
  const { tagWorkerInfraFault } = require('./tool-loop-audit.js');
  const normal = rec();
  assert.equal(tagWorkerInfraFault(normal, classifySession), 'normal');
  assert.equal(normal.blockerType, undefined);
  assert.equal(normal.blockerTag, undefined);
  assert.equal(normal.countsAgainstRetryBudget, undefined);
  assert.equal(normal.workerHealthAlert, undefined);
  const off = rec({ toolsEnabled: false, toolClientInitialized: false, toolCallCount: 0, toolResultCount: 0 });
  assert.equal(tagWorkerInfraFault(off, classifySession), 'tools-disabled-intentional');
  assert.equal(off.blockerType, undefined);
  assert.equal(off.blockerTag, undefined);
  assert.equal(off.countsAgainstRetryBudget, undefined);
  assert.equal(off.workerHealthAlert, undefined);
});

test('continuation/retry: a pass that expected tools and got no results does not spend the retry budget', () => {
  const { tagWorkerInfraFault } = require('./tool-loop-audit.js');
  let budgetSpent = 0;
  const charge = (r) => {
    if (tagWorkerInfraFault(r, classifySession) === 'worker-infra-fault') return;
    budgetSpent += 1;
  };
  charge(rec({ toolCallCount: 0, toolResultCount: 0, toolFailureReason: 'no-tool-results' }));
  assert.equal(budgetSpent, 0);
  charge(rec());
  assert.equal(budgetSpent, 1);
});

test('TypeError: toolCallCount is a string', () => {
  assert.throws(() => classifySession(rec({ toolCallCount: '3' })), /toolCallCount/);
});

test('TypeError: toolResultCount is a string', () => {
  assert.throws(() => classifySession(rec({ toolResultCount: '0' })), /toolResultCount/);
});

test('TypeError: toolFailureReason is a number', () => {
  assert.throws(() => classifySession(rec({ toolFailureReason: 5 })), /toolFailureReason/);
});
