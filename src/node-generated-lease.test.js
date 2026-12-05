'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { applyGeneratedLease } = require('./node-generated-lease.js');
const { registerTaskSource } = require('./task-source-registry.js');

// Five test cases for the node-generated-lease helper

test('node id grimm stamps leasedTo: grimm on a core-scope task', () => {
  // Register pipeline_forensics_fix as a core-scope source for this test
  registerTaskSource('pipeline_forensics_fix', {
    scope: 'core',
    priority: 50,
    next: () => null,
  });

  const task = { id: 'test-task', source: 'pipeline_forensics_fix' };
  const env = { AGENT_MANAGER_NODE_ID: 'grimm' };
  const result = applyGeneratedLease(task, env);
  assert.equal(result, 'lease');
  assert.equal(task.leasedTo, 'grimm');
});

test('node id wok (ledger owner) leaves the task untouched', () => {
  const task = { id: 'test-task', source: 'pipeline_forensics_fix' };
  const env = { AGENT_MANAGER_NODE_ID: 'wok' };
  const result = applyGeneratedLease(task, env);
  assert.equal(result, 'leave');
  assert.equal(task.leasedTo, undefined);
});

test('unset node id leaves the task untouched', () => {
  const task = { id: 'test-task', source: 'pipeline_forensics_fix' };
  const env = { AGENT_MANAGER_NODE_ID: '' };
  const result = applyGeneratedLease(task, env);
  assert.equal(result, 'leave');
  assert.equal(task.leasedTo, undefined);

  const task2 = { id: 'test-task-2', source: 'pipeline_forensics_fix' };
  const env2 = {};
  const result2 = applyGeneratedLease(task2, env2);
  assert.equal(result2, 'leave');
  assert.equal(task2.leasedTo, undefined);
});

test('a task that already has leasedTo is never overwritten', () => {
  const task = { id: 'test-task', source: 'pipeline_forensics_fix', leasedTo: 'other-node' };
  const env = { AGENT_MANAGER_NODE_ID: 'grimm' };
  const result = applyGeneratedLease(task, env);
  assert.equal(result, 'leave');
  assert.equal(task.leasedTo, 'other-node');
});

test('a non-core source is left alone even on a non-owner node', () => {
  // Register a non-core source for this test
  registerTaskSource('test_project_source', {
    scope: 'project',
    priority: 50,
    next: () => null,
  });

  const task = { id: 'test-task', source: 'test_project_source' };
  const env = { AGENT_MANAGER_NODE_ID: 'grimm' };
  const result = applyGeneratedLease(task, env);
  assert.equal(result, 'leave');
  assert.equal(task.leasedTo, undefined);
});

// Ten-tick flood test: simulate ten generation ticks on a non-owner node
test('ten ticks on grimm does not accumulate unclaimable pending files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-flood-test-'));
  const pendingDir = path.join(tmpDir, 'queue', 'pending');
  fs.mkdirSync(pendingDir, { recursive: true });

  // Register a core-scope source for the test
  registerTaskSource('test_core_source', {
    scope: 'core',
    priority: 50,
    next: () => ({
      id: `test-core-${Date.now()}-${Math.random()}`,
      source: 'test_core_source',
      domain: 'default',
      title: 'Test Core Task',
    }),
  });

  const env = { AGENT_MANAGER_NODE_ID: 'grimm' };

  // Simulate ten ticks
  for (let i = 0; i < 10; i++) {
    const task = {
      id: `test-core-tick-${i}`,
      source: 'test_core_source',
      domain: 'default',
      title: 'Test Core Task',
    };
    applyGeneratedLease(task, env);
    // Write the task file directly (simulating writeTask)
    const file = path.join(pendingDir, `${task.id}.json`);
    fs.writeFileSync(file, JSON.stringify(task));
  }

  // Check all pending files have leasedTo: 'grimm'
  const pendingFiles = fs.readdirSync(pendingDir).filter((f) => f.endsWith('.json'));
  assert.equal(pendingFiles.length, 10, `expected 10 pending files, got ${pendingFiles.length}`);

  for (const file of pendingFiles) {
    const task = JSON.parse(fs.readFileSync(path.join(pendingDir, file), 'utf8'));
    assert.equal(task.leasedTo, 'grimm', `file ${file} should have leasedTo: 'grimm'`);
  }

  // Cleanup
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
