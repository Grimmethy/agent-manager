'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Test for borrowFromProject and critical-borrow-failed history event recording.
// Run: node --test src/critical-borrow-history.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

test('borrowFromProject returns tasks from a project', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-test-'));
  const pipelineDir = path.join(tmpDir, 'project');
  const queueDir = path.join(pipelineDir, 'queue');
  const pendingDir = path.join(queueDir, 'pending');
  fs.mkdirSync(pendingDir, { recursive: true });

  // Create a test task
  const task = { id: 'test-task-1', title: 'Test Task' };
  fs.writeFileSync(path.join(pendingDir, 'test-task-1.json'), JSON.stringify(task));

  const project = {
    label: 'test-project',
    repoRoot: path.join(tmpDir, 'repo'),
    pipelineDir,
    domainsPath: path.join(pipelineDir, 'task-domains.json'),
    applyRepoRoot: null,
    grepDirs: null,
  };

  const { borrowFromProject } = require('./pool-projects.js');
  const tasks = borrowFromProject(project);

  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, 'test-task-1');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('borrowFromProject with onlyCritical filters by criticalTaskId', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-test-'));
  const pipelineDir = path.join(tmpDir, 'project');
  const queueDir = path.join(pipelineDir, 'queue');
  const pendingDir = path.join(queueDir, 'pending');
  fs.mkdirSync(pendingDir, { recursive: true });

  // Create tasks: one matching critical, one not
  const criticalTask = { id: 'critical-task-1', title: 'Critical Task', hubPieceOf: null };
  const otherTask = { id: 'other-task-1', title: 'Other Task', hubPieceOf: null };
  fs.writeFileSync(path.join(pendingDir, 'critical-task-1.json'), JSON.stringify(criticalTask));
  fs.writeFileSync(path.join(pendingDir, 'other-task-1.json'), JSON.stringify(otherTask));

  const project = {
    label: 'test-project',
    repoRoot: path.join(tmpDir, 'repo'),
    pipelineDir,
    domainsPath: path.join(pipelineDir, 'task-domains.json'),
    applyRepoRoot: null,
    grepDirs: null,
  };

  const { borrowFromProject } = require('./pool-projects.js');
  const tasks = borrowFromProject(project, { onlyCritical: true, criticalTaskId: 'critical-task-1' });

  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, 'critical-task-1');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('borrowFromProject logs critical-borrow-failed when no matching task found', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-test-'));
  const homePipelineDir = path.join(tmpDir, 'home');
  const instancesDir = path.join(homePipelineDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });

  const projectDir = path.join(tmpDir, 'project');
  const queueDir = path.join(projectDir, 'queue');
  const pendingDir = path.join(queueDir, 'pending');
  fs.mkdirSync(pendingDir, { recursive: true });

  // Create a task that does NOT match the critical id
  const otherTask = { id: 'other-task-1', title: 'Other Task', hubPieceOf: null };
  fs.writeFileSync(path.join(pendingDir, 'other-task-1.json'), JSON.stringify(otherTask));

  const project = {
    label: 'test-project',
    repoRoot: path.join(tmpDir, 'repo'),
    pipelineDir: projectDir,
    domainsPath: path.join(projectDir, 'task-domains.json'),
    applyRepoRoot: null,
    grepDirs: null,
  };

  const { borrowFromProject } = require('./pool-projects.js');

  // Mock process.env.AGENT_MANAGER_PIPELINE_DIR to simulate being in the home project
  const originalEnv = process.env.AGENT_MANAGER_PIPELINE_DIR;
  process.env.AGENT_MANAGER_PIPELINE_DIR = homePipelineDir;

  try {
    borrowFromProject(project, { onlyCritical: true, criticalTaskId: 'nonexistent-task' });

    // Check that the history event was written
    const historyFile = path.join(instancesDir, 'pipeline-history.log');
    assert.ok(fs.existsSync(historyFile), 'History file should exist');

    const logContent = fs.readFileSync(historyFile, 'utf8');
    const lines = logContent.trim().split('\n').filter(Boolean);
    assert.ok(lines.length > 0, 'History log should have at least one entry');

    // Find the critical-borrow-failed event
    const failedEvent = lines.map((line) => JSON.parse(line)).find((e) => e.type === 'critical-borrow-failed');
    assert.ok(failedEvent, 'Should have a critical-borrow-failed event');

    // Verify the event fields
    assert.equal(failedEvent.criticalTaskId, 'nonexistent-task');
    assert.equal(failedEvent.criticalProject, 'test-project');
    assert.ok(failedEvent.homeProject, 'homeProject should be set');
    assert.ok(failedEvent.timestamp, 'timestamp should be set');
  } finally {
    if (originalEnv === undefined) {
      delete process.env.AGENT_MANAGER_PIPELINE_DIR;
    } else {
      process.env.AGENT_MANAGER_PIPELINE_DIR = originalEnv;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('logHistoryEvent normalizes entry to required fields', () => {
  const { logHistoryEvent } = require('./history.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-test-'));
  const instancesDir = path.join(tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });

  try {
    const result = logHistoryEvent(tmpDir, 'critical-borrow-failed', {
      criticalTaskId: 'task-1',
      criticalProject: 'proj-1',
      homeProject: 'home-1',
    });

    assert.ok(result, 'logHistoryEvent should return true');

    const historyFile = path.join(tmpDir, 'instances', 'pipeline-history.log');
    const logContent = fs.readFileSync(historyFile, 'utf8');
    const entry = JSON.parse(logContent.trim());

    assert.equal(entry.type, 'critical-borrow-failed');
    assert.equal(entry.criticalTaskId, 'task-1');
    assert.equal(entry.criticalProject, 'proj-1');
    assert.equal(entry.homeProject, 'home-1');
    assert.ok(entry.timestamp, 'timestamp should be auto-generated');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
