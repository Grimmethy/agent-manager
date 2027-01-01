'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifySession } = require('../src/infra-fault-detector.js');
const { tagWorkerInfraFault } = require('../src/tool-loop-audit.js');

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

test('tagWorkerInfraFault: worker-infra-fault tags the record and keeps it off the retry budget', () => {
  const r = rec({ toolCallCount: 0, toolResultCount: 0, toolFailureReason: 'no-tool-results' });
  assert.equal(tagWorkerInfraFault(r, classifySession), 'worker-infra-fault');
  assert.equal(r.blockerType, 'worker-infra-fault');
  assert.equal(r.blockerTag, 'BLOCKER-TYPE=worker-infra-fault');
  assert.equal(r.countsAgainstRetryBudget, false);
  assert.equal(r.workerHealthAlert.kind, 'worker-infra-fault');
});

test('tagWorkerInfraFault: normal and tools-disabled records are left untagged', () => {
  const normal = rec();
  assert.equal(tagWorkerInfraFault(normal, classifySession), 'normal');
  assert.equal(normal.blockerType, undefined);
  const off = rec({ toolsEnabled: false, toolClientInitialized: false, toolCallCount: 0, toolResultCount: 0 });
  assert.equal(tagWorkerInfraFault(off, classifySession), 'tools-disabled-intentional');
  assert.equal(off.blockerType, undefined);
});

test('continuation/retry: a pass that expected tools and got no results does not spend the retry budget', () => {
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

test('TypeError: record is null', () => {
  assert.throws(() => classifySession(null), TypeError);
});

test('TypeError: toolSessionTelemetry missing', () => {
  assert.throws(() => classifySession({}), TypeError);
});

test('TypeError: toolsEnabled is a string', () => {
  assert.throws(() => classifySession(rec({ toolsEnabled: 'true' })), { name: 'TypeError', message: /toolsEnabled/ });
});

test('TypeError: toolCallCount is a string', () => {
  assert.throws(() => classifySession(rec({ toolCallCount: '3' })), { name: 'TypeError', message: /toolCallCount/ });
});

test('TypeError: toolFailureReason is a number', () => {
  assert.throws(() => classifySession(rec({ toolFailureReason: 5 })), { name: 'TypeError', message: /toolFailureReason/ });
});

// --- classifySession: each branch on its own ---

test('normal: tool client not initialized with zero results is not an infra fault', () => {
  assert.equal(classifySession(rec({ toolClientInitialized: false, toolResultCount: 0 })), 'normal');
});

test('normal: a single tool result clears the fault', () => {
  assert.equal(classifySession(rec({ toolResultCount: 1 })), 'normal');
});

test('tools-disabled-intentional wins over a zero-result client-up record', () => {
  const r = rec({ toolsEnabled: false, toolClientInitialized: true, toolCallCount: 0, toolResultCount: 0 });
  assert.equal(classifySession(r), 'tools-disabled-intentional');
});

test('normal: a string toolFailureReason is accepted and does not throw', () => {
  assert.equal(classifySession(rec({ toolFailureReason: 'no-tool-results', toolResultCount: 3 })), 'normal');
});

// --- classifySession: every validation throw, checked by exact message ---

test('TypeError: record null gives the record message', () => {
  assert.throws(() => classifySession(null), { name: 'TypeError', message: /record must be a non-null object/ });
});

test('TypeError: record array gives the record message', () => {
  assert.throws(() => classifySession([]), { name: 'TypeError', message: /record must be a non-null object/ });
});

test('TypeError: missing telemetry gives the telemetry message', () => {
  assert.throws(() => classifySession({}), { name: 'TypeError', message: /toolSessionTelemetry is missing/ });
});

test('TypeError: telemetry array gives the telemetry message', () => {
  assert.throws(() => classifySession({ toolSessionTelemetry: [] }), { name: 'TypeError', message: /toolSessionTelemetry is missing/ });
});

test('TypeError: toolsEnabled string gives the toolsEnabled message', () => {
  assert.throws(() => classifySession(rec({ toolsEnabled: 'true' })), { name: 'TypeError', message: /toolsEnabled must be a boolean/ });
});

test('TypeError: toolClientInitialized string gives its message', () => {
  assert.throws(() => classifySession(rec({ toolClientInitialized: 'yes' })), { name: 'TypeError', message: /toolClientInitialized must be a boolean/ });
});

test('TypeError: toolCallCount string gives its message', () => {
  assert.throws(() => classifySession(rec({ toolCallCount: '3' })), { name: 'TypeError', message: /toolCallCount must be a number/ });
});

test('TypeError: toolResultCount string gives its message', () => {
  assert.throws(() => classifySession(rec({ toolResultCount: '0' })), { name: 'TypeError', message: /toolResultCount must be a number/ });
});

test('TypeError: toolFailureReason undefined gives the string-or-null message', () => {
  assert.throws(() => classifySession(rec({ toolFailureReason: undefined })), { name: 'TypeError', message: /toolFailureReason must be a string or null/ });
});

test('TypeError: toolFailureReason number gives the string-or-null message', () => {
  assert.throws(() => classifySession(rec({ toolFailureReason: 5 })), { name: 'TypeError', message: /toolFailureReason must be a string or null/ });
});

// --- tagWorkerInfraFault: tagging and passthrough, with stub classifiers ---

test('tagWorkerInfraFault: calls the injected classifier and returns its verdict unchanged', () => {
  const seen = [];
  const stub = (r) => {
    seen.push(r);
    return 'tools-disabled-intentional';
  };
  const r = rec();
  assert.equal(tagWorkerInfraFault(r, stub), 'tools-disabled-intentional');
  assert.equal(seen.length, 1);
  assert.equal(seen[0], r);
  assert.equal(r.blockerType, undefined);
  assert.equal(r.countsAgainstRetryBudget, undefined);
  assert.equal(r.workerHealthAlert, undefined);
});

test('tagWorkerInfraFault: tagging follows the stub verdict, not the telemetry', () => {
  const r = rec({ toolFailureReason: 'no-tool-results' });
  assert.equal(tagWorkerInfraFault(r, () => 'worker-infra-fault'), 'worker-infra-fault');
  assert.equal(r.blockerType, 'worker-infra-fault');
  assert.equal(r.blockerTag, 'BLOCKER-TYPE=worker-infra-fault');
  assert.equal(r.countsAgainstRetryBudget, false);
  assert.equal(r.workerHealthAlert.toolFailureReason, 'no-tool-results');
});

test('tagWorkerInfraFault: workerHealthAlert carries the failure reason exactly', () => {
  const r = rec({ toolCallCount: 0, toolResultCount: 0, toolFailureReason: 'no-tool-results' });
  tagWorkerInfraFault(r, classifySession);
  assert.deepEqual(r.workerHealthAlert, { kind: 'worker-infra-fault', toolFailureReason: 'no-tool-results' });
});

test('tagWorkerInfraFault: a normal verdict leaves countsAgainstRetryBudget and workerHealthAlert unset', () => {
  const r = rec();
  assert.equal(tagWorkerInfraFault(r, () => 'normal'), 'normal');
  assert.equal(r.countsAgainstRetryBudget, undefined);
  assert.equal(r.workerHealthAlert, undefined);
});

test('tagWorkerInfraFault: malformed telemetry throws and leaves the record untagged', () => {
  const r = rec({ toolsEnabled: 'true' });
  assert.throws(() => tagWorkerInfraFault(r, classifySession), { name: 'TypeError', message: /toolsEnabled must be a boolean/ });
  assert.equal(r.blockerType, undefined);
  assert.equal(r.workerHealthAlert, undefined);
});
