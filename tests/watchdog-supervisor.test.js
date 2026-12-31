const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const REPO = path.join(__dirname, '..');
const SUPERVISOR = path.join(REPO, 'scripts', 'watchdog-supervisor.sh');
const FIXTURE = path.join(REPO, 'tests', 'fixtures', 'watchdog-standin.sh');
const CASE_TIMEOUT_MS = 15000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readOr(file, fallback) {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch (e) { return fallback; }
}

function lineCount(file) {
  const text = readOr(file, '');
  return text ? text.split('\n').length : 0;
}

async function waitFor(predicate, what) {
  const deadline = Date.now() + CASE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// counterStart: when given, the fixture's counter already holds that many runs, so the first child run is a later run and sleeps.
function setup(counterStart) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-sup-'));
  const stateDir = path.join(home, '.local', 'state', 'agent-manager');
  fs.mkdirSync(stateDir, { recursive: true });
  const notifier = path.join(home, 'recording-notifier.sh');
  fs.writeFileSync(notifier, '#!/usr/bin/env bash\necho "$*" >> "$HOME/notifier.log"\n');
  fs.chmodSync(notifier, 0o755);
  const ctx = {
    home,
    stateDir,
    notifier,
    pidDir: path.join(stateDir, 'pids'),
    counter: path.join(home, 'watchdog-standin.count'),
    log: path.join(home, 'notifier.log'),
    sup: null,
  };
  if (counterStart !== undefined) fs.writeFileSync(ctx.counter, String(counterStart));
  return ctx;
}

function startSupervisor(ctx) {
  ctx.sup = spawn('bash', [SUPERVISOR, '--', 'bash', FIXTURE], {
    env: { ...process.env, HOME: ctx.home, AGENT_MANAGER_NOTIFIER: ctx.notifier },
    stdio: 'ignore',
  });
  return ctx.sup;
}

async function waitForExit(child) {
  let timer;
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('supervisor did not exit')), CASE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([exited, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Kills only what this test spawned: the child and supervisor pids the supervisor wrote, and the supervisor process itself.
function teardown(ctx) {
  for (const name of ['watchdog.pid', 'watchdog-supervisor.pid']) {
    const pid = Number(readOr(path.join(ctx.pidDir, name), ''));
    if (pid > 0) {
      try { process.kill(pid, 'SIGKILL'); } catch (e) { /* already gone */ }
    }
  }
  if (ctx.sup && ctx.sup.exitCode === null && ctx.sup.signalCode === null) ctx.sup.kill('SIGKILL');
  fs.rmSync(ctx.home, { recursive: true, force: true });
}

test('writes the supervisor pid and the child pid', async () => {
  const ctx = setup(1);
  try {
    const sup = startSupervisor(ctx);
    const supPidFile = path.join(ctx.pidDir, 'watchdog-supervisor.pid');
    const childPidFile = path.join(ctx.pidDir, 'watchdog.pid');
    await waitFor(() => readOr(ctx.counter, '') === '2', 'the child to run');
    await waitFor(() => readOr(childPidFile, '') !== '', 'the child pid file');
    assert.strictEqual(readOr(supPidFile, ''), String(sup.pid));
    const childPid = Number(readOr(childPidFile, ''));
    assert.ok(childPid > 0 && childPid !== sup.pid);
    process.kill(childPid, 0); // throws if the child is not alive
  } finally {
    teardown(ctx);
  }
});

test('an unexpected child exit restarts the child once and tells the owner once', async () => {
  const ctx = setup(undefined);
  try {
    startSupervisor(ctx);
    await waitFor(() => readOr(ctx.counter, '') === '2', 'the restarted child to run');
    assert.strictEqual(lineCount(ctx.log), 1);
    await sleep(300);
    assert.strictEqual(readOr(ctx.counter, ''), '2');
    assert.strictEqual(lineCount(ctx.log), 1);
  } finally {
    teardown(ctx);
  }
});

test('a stop request at child exit means no restart and no message', async () => {
  const ctx = setup(undefined);
  try {
    fs.writeFileSync(path.join(ctx.stateDir, 'watchdog-stop-requested'), '');
    const sup = startSupervisor(ctx);
    const result = await waitForExit(sup);
    assert.strictEqual(result.code, 0);
    assert.strictEqual(readOr(ctx.counter, ''), '1');
    assert.strictEqual(fs.existsSync(ctx.log), false);
  } finally {
    teardown(ctx);
  }
});

test('TERM to the supervisor stops the child with no restart and no message', async () => {
  const ctx = setup(1);
  try {
    const sup = startSupervisor(ctx);
    await waitFor(() => readOr(ctx.counter, '') === '2', 'the child to run');
    sup.kill('SIGTERM');
    await waitForExit(sup);
    assert.strictEqual(readOr(ctx.counter, ''), '2');
    assert.strictEqual(fs.existsSync(ctx.log), false);
  } finally {
    teardown(ctx);
  }
});
