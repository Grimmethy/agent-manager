'use strict';

// Verifies apply-task.js routes its brain-dump close through the task-resolved hook.

process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || process.cwd();

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { applyTask } = require('./apply-task.js');
const { setHook, getHook, resetHooks } = require('./lib/apply-core.js');

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'resolved-hook-'));
});
afterEach(() => {
  resetHooks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('research apply calls the taskResolved hook with task, brainDumpPath and note', () => {
  const calls = [];
  setHook('taskResolved', (args) => calls.push(args));

  const brainDumpPath = path.join(tmp, 'brain-dump.json');
  const task = {
    id: 'research-hook-test-1',
    domain: 'research',
    researchDoc: 'Some findings.',
    promptContext: { secondBrainPath: 'research/hook-test.md', brainDumpEntryId: 'BD-1' },
  };

  const result = applyTask(task, {
    repoRoot: tmp,
    pipelineDir: tmp,
    secondBrainDir: tmp,
    brainDumpPath,
    gitRunner: {},
  });

  assert.equal(result.succeeded, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].task, task);
  assert.equal(calls[0].brainDumpPath, brainDumpPath);
  assert.match(calls[0].note, /^Researched and filed to .+ -- Task: research-hook-test-1$/);
});

test('default closeOriginatingBrainDumpEntry does not call storeAdapter.closeEntry when brainDumpEntryId is missing', () => {
  // Seam: the taskResolved hook spy proves applyTask reached the hook; it wraps the default
  // implementation so the real closeOriginatingBrainDumpEntry still runs underneath.
  const resolvedCalls = [];
  const defaultResolved = getHook('taskResolved');
  setHook('taskResolved', (args) => {
    resolvedCalls.push(args);
    return defaultResolved(args);
  });
  const closeCalls = [];
  setHook('storeAdapter', { closeEntry: (args) => closeCalls.push(args) });

  const task = {
    id: 'research-no-entry-1',
    domain: 'research',
    researchDoc: 'Some findings.',
    promptContext: { secondBrainPath: 'research/no-entry.md' },
  };

  const result = applyTask(task, {
    repoRoot: tmp,
    pipelineDir: tmp,
    secondBrainDir: tmp,
    brainDumpPath: path.join(tmp, 'brain-dump.json'),
    gitRunner: {},
  });

  assert.equal(result.succeeded, true);
  assert.equal(resolvedCalls.length, 1);
  assert.equal(closeCalls.length, 0);
});
