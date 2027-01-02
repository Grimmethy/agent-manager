'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { drain, fsWatchWaiter } = require('./blocked-retry-trigger.js');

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

test('fsWatchWaiter: only a rename of an existing .json file starts a run', async () => {
  const root = newRoot();
  const A = makeProject(root, 'alpha');
  const dir = path.join(A.pipelineDir, 'queue', 'blocked');
  const watched = [];
  const fakeWatch = (d, listener) => { watched.push({ d, listener }); return { on() {} }; };
  const present = new Set(['task-1.json']);
  const exists = (f) => present.has(path.basename(f));
  const events = [];
  fsWatchWaiter([A], { watch: fakeWatch, exists })((name) => events.push(name));
  assert.equal(watched.length, 1);
  assert.equal(watched[0].d, dir);
  const fire = watched[0].listener;
  fire('change', 'task-1.json');
  fire('rename', 'gone.json');
  fire('rename', 'notes.txt');
  fire('rename', null);
  assert.deepEqual(events, []);
  fire('rename', 'task-1.json');
  assert.deepEqual(events, ['alpha']);
});

test('start runs go one after another in projects-list order, and a failed one does not stop the next', async () => {
  const root = newRoot();
  const A = makeProject(root, 'alpha');
  const B = makeProject(root, 'beta');
  const C = makeProject(root, 'gamma');
  addBlocked(A, 1);
  addBlocked(B, 1);
  addBlocked(C, 1);
  const rec = recorder('beta');
  const logs = [];
  await drain({
    waitForChangeFn: scriptedWatch([]),
    runFn: rec.runFn,
    logFn: (m) => logs.push(m),
    projects: [A, B, C],
    envFor: (name) => [`${name.toUpperCase()}=1`],
  });
  assert.deepEqual(rec.calls.map((c) => c.name), ['alpha', 'beta', 'gamma']);
  assert.equal(rec.maxActive(), 1);
  assert.ok(logs.some((m) => m.includes('beta')), `no log names beta: ${JSON.stringify(logs)}`);
});

test('a project whose event arrives during the start runs at once and is not started again by the start list', async () => {
  const root = newRoot();
  const A = makeProject(root, 'alpha');
  const B = makeProject(root, 'beta');
  addBlocked(A, 1);
  addBlocked(B, 1);
  const rec = recorder(null);
  await drain({
    waitForChangeFn: scriptedWatch([{ names: ['beta'] }]),
    runFn: rec.runFn,
    logFn: () => {},
    projects: [A, B],
    envFor: (name) => [name],
  });
  assert.equal(rec.calls.filter((c) => c.name === 'beta').length, 1);
  assert.equal(rec.calls.filter((c) => c.name === 'alpha').length, 1);
});

test('waitForChangeFn is called before the first start run', async () => {
  const root = newRoot();
  const A = makeProject(root, 'alpha');
  addBlocked(A, 1);
  const order = [];
  await drain({
    waitForChangeFn: async () => { order.push('watch'); },
    runFn: async (name) => { order.push(`run:${name}`); },
    logFn: () => {},
    projects: [A],
    envFor: () => [],
  });
  assert.deepEqual(order, ['watch', 'run:alpha']);
});

// CLI: starts the real CLI as a child process. Temp dirs only; the child is ended by its own pid.
const { spawn } = require('child_process');
const CLI = path.join(__dirname, 'blocked-retry-trigger.js');

async function waitFor(pred, ms) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timed out waiting for the CLI');
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('cliMain: main and one other project each get one run, the main run inherits the watcher env, and the child stays alive', async () => {
  const { spawn } = require('child_process');
  const root = newRoot();
  const main = makeProject(root, 'main');
  const other = makeProject(root, 'other');
  addBlocked(main, 1);
  addBlocked(other, 1);
  const repo = path.join(root, 'other-repo');
  fs.mkdirSync(repo);
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ label: 'other', repoRoot: repo, pipelineDir: other.pipelineDir }]));
  const runLog = path.join(root, 'runs.log');
  const runCmd = "printf '%s %s\\n' \"$AGENT_MANAGER_PIPELINE_DIR\" \"$(pwd)\" >> '" + runLog + "'";
  const child = spawn(process.execPath, [path.join(__dirname, 'blocked-retry-trigger.js'), '--drain', main.pipelineDir, path.join(root, 'instances')], {
    env: { ...process.env, AGENT_MANAGER_PROJECTS_PATH: projectsPath, AGENT_MANAGER_PIPELINE_DIR: main.pipelineDir, AGENT_MANAGER_BLOCKED_RETRY_CMD: runCmd },
    stdio: 'inherit',
  });
  try {
    const deadline = Date.now() + 20000;
    let lines = [];
    while (Date.now() < deadline) {
      lines = fs.existsSync(runLog) ? fs.readFileSync(runLog, 'utf8').split('\n').filter(Boolean) : [];
      if (lines.length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(lines.length, 2, `expected 2 runs, got ${JSON.stringify(lines)}`);
    assert.equal(child.exitCode, null, 'child exited after the start runs');
    assert.ok(lines.some((l) => l.startsWith(main.pipelineDir + ' ')), `no main run: ${JSON.stringify(lines)}`);
    assert.ok(lines.some((l) => l.startsWith(other.pipelineDir + ' ')), `no other run: ${JSON.stringify(lines)}`);
  } finally {
    process.kill(child.pid, 'SIGTERM');
  }
});

test('cliMain: a third project whose lookup is refused is named in the log and the other two still run', async () => {
  const root = newRoot();
  const main = makeProject(root, 'main');
  const other = makeProject(root, 'other');
  const stuck = makeProject(root, 'stuck');
  addBlocked(main, 1);
  addBlocked(other, 1);
  addBlocked(stuck, 1);
  const mainRepo = path.join(root, 'main-repo');
  const otherRepo = path.join(root, 'other-repo');
  fs.mkdirSync(mainRepo);
  fs.mkdirSync(otherRepo);
  const projectsPath = path.join(root, 'projects.json');
  // stuck shares the main repo: the watcher lists it (no active project), but --env-args excludes the repo of the active project, so its lookup is refused.
  fs.writeFileSync(projectsPath, JSON.stringify([
    { label: 'other', repoRoot: otherRepo, pipelineDir: other.pipelineDir },
    { label: 'stuck', repoRoot: mainRepo, pipelineDir: stuck.pipelineDir },
  ]));
  const runLog = path.join(root, 'runs.log');
  const runCmd = "printf '%s\\n' \"$AGENT_MANAGER_PIPELINE_DIR\" >> '" + runLog + "'";
  const child = spawn(process.execPath, [CLI, '--drain', main.pipelineDir, path.join(root, 'instances')], {
    env: { ...process.env, AGENT_MANAGER_PROJECTS_PATH: projectsPath, AGENT_MANAGER_PIPELINE_DIR: main.pipelineDir, AGENT_MANAGER_REPO_ROOT: mainRepo, AGENT_MANAGER_BLOCKED_RETRY_CMD: runCmd },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  try {
    const deadline = Date.now() + 20000;
    let lines = [];
    while (Date.now() < deadline) {
      lines = fs.existsSync(runLog) ? fs.readFileSync(runLog, 'utf8').split('\n').filter(Boolean) : [];
      if (lines.length >= 2 && stderr.includes('blocked-retry: stuck is not watched:')) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(stderr.includes('blocked-retry: stuck is not watched:'), `no refusal log: ${stderr}`);
    assert.equal(lines.length, 2, `expected 2 runs, got ${JSON.stringify(lines)}`);
    assert.ok(lines.some((l) => l === fs.realpathSync(main.pipelineDir)), `no main run: ${JSON.stringify(lines)}`);
    assert.ok(lines.some((l) => l === fs.realpathSync(other.pipelineDir)), `no other run: ${JSON.stringify(lines)}`);
    assert.equal(child.exitCode, null, `child exited: ${stderr}`);
  } finally {
    try { process.kill(child.pid, 'SIGTERM'); } catch { /* already gone */ }
  }
});
