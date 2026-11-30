'use strict';

// size-refactor-on-merge.test.js -- tests for the size-refactor-on-merge journal consumer.
//
// Uses a temporary pipeline directory, injected git (returns controlled file lists for diff), and
// injected filer (tracks calls to fileRefactorTasks). Run: node --test src/size-refactor-on-merge.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runNormal, runCatchUp } = require('../src/size-refactor-on-merge.js');
const { fileRefactorTasks } = require('../src/size-refactor-filer.js');

const STATE_FILE = 'size-refactor-on-merge-state.json';

function makePipelineDir(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `size-refactor-${label}-`));
  const pipelineDir = path.join(root, 'pipe');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'done'), { recursive: true });
  fs.mkdirSync(path.join(pipelineDir, 'queue-events', 'positions'), { recursive: true });
  return { pipelineDir, repoRoot: root };
}

function appendEvent(pipelineDir, event) {
  const dir = path.join(pipelineDir, 'queue-events');
  fs.mkdirSync(dir, { recursive: true });
  const journal = path.join(dir, 'journal.jsonl');
  fs.appendFileSync(journal, JSON.stringify(event) + '\n');
}

test('a branch_merged event with an over-cap file files one refactor task', async () => {
  const { pipelineDir, repoRoot } = makePipelineDir('one-offender');
  // Create a file that is over the cap (500 lines)
  const bigFile = path.join(repoRoot, 'big.js');
  fs.writeFileSync(bigFile, Array(501).fill('// line').join('\n'));

  // Inject a branch_merged event
  appendEvent(pipelineDir, {
    at: new Date().toISOString(),
    type: 'branch_merged',
    branch: 'agent/test-1',
    taskId: 'test-1',
    sha: 'abc123',
    project: repoRoot,
  });

  // Mock git to return the big file as changed
  const git = (root, args) => {
    if (args[0] === 'diff' && args[1] === '--name-only') {
      return { code: 0, out: 'big.js\n' };
    }
    return { code: 1, out: '' };
  };

  const summary = await runNormal({ pipelineDir, repoRoot, env: { AGENT_MANAGER_SIZE_REFACTOR: 'on' }, git });
  assert.equal(summary.filed.length, 1);
  assert.ok(summary.filed[0].includes('big'));
});

test('a second event for the same over-cap file files none (dedupe)', async () => {
  const { pipelineDir, repoRoot } = makePipelineDir('dedupe');
  const bigFile = path.join(repoRoot, 'big.js');
  fs.writeFileSync(bigFile, Array(501).fill('// line').join('\n'));

  // First event
  appendEvent(pipelineDir, {
    at: new Date().toISOString(),
    type: 'branch_merged',
    branch: 'agent/test-1',
    taskId: 'test-1',
    sha: 'abc123',
    project: repoRoot,
  });

  const git = (root, args) => {
    if (args[0] === 'diff' && args[1] === '--name-only') {
      return { code: 0, out: 'big.js\n' };
    }
    return { code: 1, out: '' };
  };

  const summary1 = await runNormal({ pipelineDir, repoRoot, env: { AGENT_MANAGER_SIZE_REFACTOR: 'on' }, git });
  assert.equal(summary1.filed.length, 1);

  // Second event (same file)
  appendEvent(pipelineDir, {
    at: new Date().toISOString(),
    type: 'branch_merged',
    branch: 'agent/test-2',
    taskId: 'test-2',
    sha: 'def456',
    project: repoRoot,
  });

  const summary2 = await runNormal({ pipelineDir, repoRoot, env: { AGENT_MANAGER_SIZE_REFACTOR: 'on' }, git });
  assert.equal(summary2.filed.length, 0);
});

test('an event whose files are all under their caps files none', async () => {
  const { pipelineDir, repoRoot } = makePipelineDir('under-cap');
  const smallFile = path.join(repoRoot, 'small.js');
  fs.writeFileSync(smallFile, Array(10).fill('// line').join('\n'));

  appendEvent(pipelineDir, {
    at: new Date().toISOString(),
    type: 'branch_merged',
    branch: 'agent/test-1',
    taskId: 'test-1',
    sha: 'abc123',
    project: repoRoot,
  });

  const git = (root, args) => {
    if (args[0] === 'diff' && args[1] === '--name-only') {
      return { code: 0, out: 'small.js\n' };
    }
    return { code: 1, out: '' };
  };

  const summary = await runNormal({ pipelineDir, repoRoot, env: { AGENT_MANAGER_SIZE_REFACTOR: 'on' }, git });
  assert.equal(summary.filed.length, 0);
});

test('no event means no git call', async () => {
  const { pipelineDir, repoRoot } = makePipelineDir('no-event');
  fs.writeFileSync(path.join(repoRoot, 'small.js'), Array(10).fill('// line').join('\n'));

  // Set up a scan state so the first run is not a full scan
  const scanStateDir = path.join(pipelineDir, 'queue-events');
  fs.mkdirSync(scanStateDir, { recursive: true });
  fs.writeFileSync(path.join(scanStateDir, 'size-refactor.scan.json'), JSON.stringify({ at: Date.now() }));

  const gitCalls = [];
  const git = (root, args) => {
    gitCalls.push(args);
    return { code: 1, out: '' };
  };

  const summary = await runNormal({ pipelineDir, repoRoot, env: { AGENT_MANAGER_SIZE_REFACTOR: 'on' }, git });
  assert.equal(gitCalls.length, 0);
  assert.equal(summary.journal.idle, true);
});

test('mode off does nothing', async () => {
  const { pipelineDir, repoRoot } = makePipelineDir('mode-off');
  const bigFile = path.join(repoRoot, 'big.js');
  fs.writeFileSync(bigFile, Array(501).fill('// line').join('\n'));

  appendEvent(pipelineDir, {
    at: new Date().toISOString(),
    type: 'branch_merged',
    branch: 'agent/test-1',
    taskId: 'test-1',
    sha: 'abc123',
    project: repoRoot,
  });

  const gitCalls = [];
  const git = (root, args) => {
    gitCalls.push(args);
    return { code: 1, out: '' };
  };

  const summary = await runNormal({ pipelineDir, repoRoot, env: { AGENT_MANAGER_SIZE_REFACTOR: 'off' }, git });
  assert.equal(gitCalls.length, 0);
  assert.equal(summary.mode, 'off');
  assert.equal(summary.filed.length, 0);
});

test('dry-run records would-file list but creates no tasks', async () => {
  const { pipelineDir, repoRoot } = makePipelineDir('dry-run');
  const bigFile = path.join(repoRoot, 'big.js');
  fs.writeFileSync(bigFile, Array(501).fill('// line').join('\n'));

  appendEvent(pipelineDir, {
    at: new Date().toISOString(),
    type: 'branch_merged',
    branch: 'agent/test-1',
    taskId: 'test-1',
    sha: 'abc123',
    project: repoRoot,
  });

  const git = (root, args) => {
    if (args[0] === 'diff' && args[1] === '--name-only') {
      return { code: 0, out: 'big.js\n' };
    }
    return { code: 1, out: '' };
  };

  const summary = await runNormal({ pipelineDir, repoRoot, env: { AGENT_MANAGER_SIZE_REFACTOR: 'dry-run' }, git });
  assert.equal(summary.mode, 'dry-run');
  assert.equal(summary.filed.length, 0);
  assert.equal(summary.wouldFile.length, 1);
  assert.equal(summary.wouldFile[0].fileId, 'big.js');
});

test('--catch-up honours --max-new', async () => {
  const { pipelineDir, repoRoot } = makePipelineDir('catch-up');
  // Create 10 files over the cap
  for (let i = 0; i < 10; i++) {
    fs.writeFileSync(path.join(repoRoot, `big-${i}.js`), Array(501).fill('// line').join('\n'));
  }

  const summary = await runCatchUp({ pipelineDir, repoRoot, apply: true, maxNew: 3 });
  assert.equal(summary.filed.length, 3);
});
