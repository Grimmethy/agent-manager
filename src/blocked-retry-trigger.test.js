'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { drain } = require('./blocked-retry-trigger.js');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function makeProject(root, name) {
  const pipelineDir = path.join(root, name);
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'blocked'), { recursive: true });
  return { name, pipelineDir };
}

function addBlocked(project, count) {
  for (let i = 0; i < count; i++) {
    fs.writeFileSync(path.join(project.pipelineDir, 'queue', 'blocked', `task-${i}.json`), '{}');
  }
}

// Fake waitForChangeFn: each batch may change files, then emits its names synchronously, then the watcher ends.
function scriptedWatch(batches) {
  return async (onEvent) => {
    for (const b of batches) {
      await tick();
      if (b.before) b.before();
      for (const name of b.names) onEvent(name);
    }
    await tick();
  };
}

// Fake runFn: records each call, tracks overlap, and throws for failFor.
function recorder(failFor) {
  const calls = [];
  let active = 0;
  let maxActive = 0;
  const runFn = async (name, env) => {
    calls.push({ name, env });
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      await tick();
      if (name === failFor) throw new Error('boom');
    } finally {
      active--;
    }
  };
  return { runFn, calls, maxActive: () => maxActive };
}

function newRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'blocked-retry-'));
}

test('one file in project B blocked/ gives exactly one run for B with B env, none for A', async () => {
  const root = newRoot();
  const A = makeProject(root, 'alpha');
  const B = makeProject(root, 'beta');
  const envs = { alpha: ['ALPHA=1'], beta: ['BETA=1'] };
  const rec = recorder(null);
  await drain({
    waitForChangeFn: scriptedWatch([{ before: () => addBlocked(B, 1), names: ['beta'] }]),
    runFn: rec.runFn,
    logFn: () => {},
    projects: [A, B],
    envFor: (name) => envs[name],
  });
  assert.equal(rec.calls.length, 1);
  assert.equal(rec.calls[0].name, 'beta');
  assert.deepEqual(rec.calls[0].env, ['BETA=1']);
  assert.ok(!rec.calls.some((c) => c.name === 'alpha'));
});

test('five files at once give two runs for one project, never overlapping', async () => {
  const root = newRoot();
  const A = makeProject(root, 'alpha');
  const B = makeProject(root, 'beta');
  const envs = { alpha: ['ALPHA=1'], beta: ['BETA=1'] };
  const rec = recorder(null);
  await drain({
    waitForChangeFn: scriptedWatch([{ before: () => addBlocked(B, 5), names: ['beta', 'beta', 'beta', 'beta', 'beta'] }]),
    runFn: rec.runFn,
    logFn: () => {},
    projects: [A, B],
    envFor: (name) => envs[name],
  });
  const betaRuns = rec.calls.filter((c) => c.name === 'beta');
  assert.ok(betaRuns.length <= 2, `expected at most 2 runs, got ${betaRuns.length}`);
  assert.equal(betaRuns.length, 2);
  assert.equal(rec.maxActive(), 1);
});

test('a failing run for alpha is logged with alpha name and beta still runs', async () => {
  const root = newRoot();
  const A = makeProject(root, 'alpha');
  const B = makeProject(root, 'beta');
  addBlocked(A, 1);
  addBlocked(B, 1);
  const envs = { alpha: ['ALPHA=1'], beta: ['BETA=1'] };
  const rec = recorder('alpha');
  const logs = [];
  await drain({
    waitForChangeFn: scriptedWatch([]),
    runFn: rec.runFn,
    logFn: (m) => logs.push(m),
    projects: [A, B],
    envFor: (name) => envs[name],
  });
  assert.ok(logs.some((m) => m.includes('alpha')), `no log names alpha: ${JSON.stringify(logs)}`);
  assert.ok(rec.calls.some((c) => c.name === 'beta'), 'beta did not run');
});

test('an empty blocked/ is not run at start', async () => {
  const root = newRoot();
  const A = makeProject(root, 'alpha');
  const B = makeProject(root, 'beta');
  const envs = { alpha: ['ALPHA=1'], beta: ['BETA=1'] };
  const rec = recorder(null);
  await drain({
    waitForChangeFn: scriptedWatch([]),
    runFn: rec.runFn,
    logFn: () => {},
    projects: [A, B],
    envFor: (name) => envs[name],
  });
  assert.equal(rec.calls.length, 0);
});
