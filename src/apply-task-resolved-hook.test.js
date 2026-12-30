'use strict';

// Verifies apply-task.js routes its brain-dump close through the task-resolved hook.

process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || process.cwd();

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { applyTask } = require('./apply-task.js');
const { setHook, resetHooks } = require('./lib/apply-core.js');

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
