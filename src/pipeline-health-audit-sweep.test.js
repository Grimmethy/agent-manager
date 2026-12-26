'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for pipeline-health-audit-sweep.js -- see its own header for the real
// incident this closes (a 22+ hour Ollama hang that pipeline-health-audit.js's own
// log-signature detection would have caught, but never ran: it was only ever reachable
// as a priority-90 task source, which never got a turn while a real backlog -- exactly
// what an unnoticed incident causes -- kept outranking it).
//
// Uses injected next/write so these don't depend on real getConfig()/log-directory
// state (see the "not due yet" integration test at the bottom for that end-to-end
// wiring, matching task-sources.test.js's own convention for this function).

const { test, afterEach } = require('node:test');

afterEach(() => require('./model-profile-registry.js').clearModelProfileRegistry());
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { pipelineHealthAuditSweep } = require('./pipeline-health-audit-sweep.js');

// pipeline_health_audit is a core-scope source (src/lib/source-scope.js). Declare the
// active project as agent-manager so the core-scope gate stays open regardless of
// AGENT_MANAGER_REPO_ROOT.
process.env.AGENT_MANAGER_CORE_SOURCES_ANYWHERE = 'true';

test('pipelineHealthAuditSweep does nothing (filed: false) when next() returns null (not due, or no anomalies)', () => {
  const result = pipelineHealthAuditSweep({ eligible: () => true, next: () => null, write: () => { throw new Error('write must not be called'); } });
  assert.deepEqual(result, { filed: false });
});

test('pipelineHealthAuditSweep writes the task and reports filed: true when next() finds an anomaly', () => {
  const task = { id: 'pipeline-health-audit-123', source: 'pipeline_health_audit', title: 'Pipeline health audit: something is wrong' };
  const writeCalls = [];
  const result = pipelineHealthAuditSweep({
    eligible: () => true,
    next: () => task,
    write: (t) => { writeCalls.push(t); return '/fake/queue/pending/pipeline-health-audit-123.json'; },
  });

  assert.equal(writeCalls.length, 1);
  assert.equal(writeCalls[0], task);
  assert.deepEqual(result, { filed: true, file: '/fake/queue/pending/pipeline-health-audit-123.json', title: task.title });
});

test('pipelineHealthAuditSweep reports { filed: false, error } instead of throwing when next() itself throws', () => {
  const result = pipelineHealthAuditSweep({ eligible: () => true, next: () => { throw new Error('boom'); }, write: () => {} });
  assert.equal(result.filed, false);
  assert.match(result.error, /boom/);
});

test('pipelineHealthAuditSweep skips (no next, no write) when the core-scope check says the active project is not agent-manager', () => {
  const calls = { next: 0, write: 0 };
  const result = pipelineHealthAuditSweep({
    eligible: () => false,
    next: () => { calls.next++; return { id: 'x', title: 'x' }; },
    write: () => { calls.write++; return '/fake'; },
  });
  assert.deepEqual(result, { filed: false, skipped: 'core-scope: active project is not agent-manager' });
  assert.equal(calls.next, 0);
  assert.equal(calls.write, 0);
});

// End-to-end wiring check, same shape as task-sources.test.js's own
// "nextPipelineHealthAuditTask returns null ... when the hourly check is not due yet" --
// proves the sweep's DEFAULT (uninjected) next/write actually resolve to the real
// task-sources.js functions, not just that the injected-dependency plumbing works.
test('pipelineHealthAuditSweep(), with no injected deps, defers to the real nextPipelineHealthAuditTask and is a no-op when not due', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-audit-sweep-wiring-test-'));
  // pipeline_health_audit is a core-scope source (src/lib/source-scope.js): declare this temp repo as the core repo.
  const savedCore = process.env.AGENT_MANAGER_CORE_REPO_ROOT;
  process.env.AGENT_MANAGER_CORE_REPO_ROOT = dir;
  t.after(() => { if (savedCore === undefined) delete process.env.AGENT_MANAGER_CORE_REPO_ROOT; else process.env.AGENT_MANAGER_CORE_REPO_ROOT = savedCore; });
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  const { clearRegistry } = require('./task-source-registry.js');
  clearRegistry();
  const { clearModelProfileRegistry } = require('./model-profile-registry.js');
  clearModelProfileRegistry();
  delete require.cache[require.resolve('./task-sources.js')];
  delete require.cache[require.resolve('./apply-group-a.js')];
  delete require.cache[require.resolve('./pipeline-health-audit-sweep.js')];
  const { markChecked } = require('./pipeline-health-audit.js');
  markChecked(path.join(dir, 'instances'), new Date());

  const { pipelineHealthAuditSweep: realSweep } = require('./pipeline-health-audit-sweep.js');
  // Active-project independent: with the core-scope gate open this is { filed: false }; when the active
  // project is not agent-manager it is the core-scope skip. Either way nothing is filed and nothing errors.
  const result = realSweep();
  assert.equal(result.filed, false);
  assert.equal(result.error, undefined);
  assert.ok(result.skipped === undefined || result.skipped === 'core-scope: active project is not agent-manager');
});
