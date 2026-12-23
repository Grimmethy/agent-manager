'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// scripts/restart-lane.sh and the local-worker.sh SIGTERM trap (HUB1316, 2026-12-08): a planned lane restart writes the restart marker, signals only the
// lane's own local-worker.sh process, and the lane's trap then writes status 'restarting' (else 'stopped').
// Run: node --test scripts/restart-lane.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'restart-lane.sh');
const WORKER = path.join(__dirname, 'local-worker.sh');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'restart-lane-test-'));
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return false; }
}

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return fn();
}

// A stand-in lane: a file named local-worker.sh run as `bash <dir>/local-worker.sh <lane>`, the same command line launch.sh and the watchdog use.
function fakeLane(dir, lane) {
  const file = path.join(dir, 'local-worker.sh');
  fs.writeFileSync(file, `trap 'echo term > "${dir}/got-term"; exit 0' TERM\nwhile true; do sleep 0.1; done\n`);
  const child = spawn('bash', [file, lane], { stdio: 'ignore' });
  return child;
}

function runScript(lane, dir, extraEnv = {}) {
  const res = spawnSync('bash', [SCRIPT, lane], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_MANAGER_INSTANCES_DIR: dir, AGENT_MANAGER_PID_DIR: path.join(dir, 'pids'), ...extraEnv },
  });
  return { status: res.status, out: JSON.parse(res.stdout.trim().split('\n').pop()) };
}

test('restart-lane.sh writes the marker and SIGTERMs the lane\'s own local-worker.sh pid', async (t) => {
  const dir = tmp();
  const child = fakeLane(dir, 'worker-zz');
  t.after(() => { if (alive(child.pid)) child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitFor(() => fs.existsSync(`/proc/${child.pid}/cmdline`) && fs.readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').includes('worker-zz'));
  fs.writeFileSync(path.join(dir, 'worker-zz.json'), JSON.stringify({ instanceId: 'worker-zz', pid: 1, daemonPid: child.pid, status: 'idle' }));
  const { status, out } = runScript('worker-zz', dir);
  assert.equal(status, 0);
  assert.equal(out.ok, true);
  assert.equal(out.pid, child.pid);
  assert.ok(fs.existsSync(path.join(dir, 'worker-zz.restart')), 'marker written');
  assert.ok(await waitFor(() => fs.existsSync(path.join(dir, 'got-term'))), 'the lane got SIGTERM');
  assert.ok(await waitFor(() => !alive(child.pid) || child.exitCode !== null));
});

test('restart-lane.sh refuses a pid that is not local-worker.sh <lane>, signals nothing and writes no marker', async (t) => {
  const dir = tmp();
  const other = spawn('sleep', ['30'], { stdio: 'ignore' });
  const sibling = fakeLane(dir, 'worker-zz9');
  t.after(() => { other.kill('SIGKILL'); sibling.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitFor(() => fs.existsSync(`/proc/${sibling.pid}/cmdline`) && fs.readFileSync(`/proc/${sibling.pid}/cmdline`, 'utf8').includes('worker-zz9'));
  fs.writeFileSync(path.join(dir, 'worker-zz.json'), JSON.stringify({ instanceId: 'worker-zz', daemonPid: other.pid }));
  let r = runScript('worker-zz', dir);
  assert.equal(r.status, 1);
  assert.equal(r.out.ok, false);
  assert.match(r.out.error, /is not local-worker.sh worker-zz/);
  // a lane whose id is a prefix of another lane's id is not mistaken for it
  fs.writeFileSync(path.join(dir, 'worker-zz.json'), JSON.stringify({ instanceId: 'worker-zz', daemonPid: sibling.pid }));
  r = runScript('worker-zz', dir);
  assert.equal(r.out.ok, false);
  assert.equal(fs.existsSync(path.join(dir, 'worker-zz.restart')), false);
  assert.ok(alive(other.pid) && alive(sibling.pid), 'nothing was signalled');
});

test('restart-lane.sh on a lane whose daemon is already gone writes the marker, signals nothing and says alreadyGone', async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const done = spawn('true', [], { stdio: 'ignore' });
  await new Promise((r) => done.on('exit', r));
  fs.writeFileSync(path.join(dir, 'worker-zz.json'), JSON.stringify({ instanceId: 'worker-zz', daemonPid: done.pid }));
  const r = runScript('worker-zz', dir);
  assert.equal(r.status, 0);
  assert.equal(r.out.ok, true);
  assert.equal(r.out.alreadyGone, true);
  assert.equal(r.out.pid, done.pid);
  assert.ok(fs.existsSync(path.join(dir, 'worker-zz.restart')), 'marker written so the watchdog starts the lane');
});

test('restart-lane.sh refuses a name that is not a worker lane and a lane with no pid', () => {
  const dir = tmp();
  try {
    assert.equal(runScript('reviewer', dir).out.ok, false);
    assert.equal(runScript('worker-x;rm', dir).out.ok, false);
    const r = runScript('worker-nobody', dir);
    assert.equal(r.out.ok, false);
    assert.match(r.out.error, /no pid recorded/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The real trap function, cut out of local-worker.sh, run with the heartbeat writer stubbed to record the status it was given.
function runTrap(dir, withMarker) {
  const src = fs.readFileSync(WORKER, 'utf8');
  const fn = src.slice(src.indexOf('on_stop_signal() {'), src.indexOf('\ntrap on_stop_signal TERM INT HUP'));
  assert.ok(fn.startsWith('on_stop_signal() {') && fn.length > 40, 'on_stop_signal found in local-worker.sh');
  if (withMarker) fs.writeFileSync(path.join(dir, 'worker-zz.restart'), 'x');
  const script = `kill_draft_group() { :; }\nwrite_heartbeat_file() { echo "$2" > "${dir}/status"; }\nINSTANCE_ID=worker-zz\nINSTANCES_DIR="${dir}"\n${fn}\non_stop_signal\n`;
  const res = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  return { code: res.status, status: fs.readFileSync(path.join(dir, 'status'), 'utf8').trim() };
}

test('local-worker.sh SIGTERM trap: restart marker -> heartbeat status restarting, marker kept; no marker -> stopped', () => {
  const dir = tmp();
  try {
    assert.deepEqual(runTrap(dir, false), { code: 0, status: 'stopped' });
    assert.deepEqual(runTrap(dir, true), { code: 0, status: 'restarting' });
    assert.ok(fs.existsSync(path.join(dir, 'worker-zz.restart')), 'the trap leaves the marker for the watchdog');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Reviewer daemon (review-runner.sh): signalled with one SIGTERM only when /proc/<pid>/cmdline is review-runner.sh <name>; anything else is refused.
function reviewerSandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-lane-test-'));
  const instances = path.join(dir, 'instances');
  const pids = path.join(dir, 'pids');
  fs.mkdirSync(instances);
  fs.mkdirSync(pids);
  return { dir, instances, pids };
}

function runReviewerScript(sb, lane) {
  const res = spawnSync('bash', [SCRIPT, lane], {
    env: { ...process.env, AGENT_MANAGER_INSTANCES_DIR: sb.instances, AGENT_MANAGER_PID_DIR: sb.pids },
    encoding: 'utf8',
  });
  return { status: res.status, out: JSON.parse(res.stdout.trim().split('\n').pop()) };
}

// A stand-in daemon: `exec -a` makes its /proc/<pid>/cmdline read as the given argv0 (plus its own argument).
function reviewerStandIn(argv0) {
  return spawn('bash', ['-c', `exec -a "${argv0}" sleep 30`], { stdio: 'ignore' });
}

function reviewerWaitExit(child) {
  return new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
}

const reviewerSettle = () => new Promise((r) => setTimeout(r, 300)); // let bash exec the stand-in so its cmdline is final

test('reviewer stand-in (review-runner.sh reviewer) gets one SIGTERM and no restart marker', async () => {
  const sb = reviewerSandbox();
  const child = reviewerStandIn('review-runner.sh reviewer');
  try {
    await reviewerSettle();
    fs.writeFileSync(path.join(sb.pids, 'reviewer.pid'), String(child.pid));
    const exited = reviewerWaitExit(child);
    const { status, out } = runReviewerScript(sb, 'reviewer');
    assert.strictEqual(status, 0);
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.pid, child.pid);
    assert.strictEqual(out.after, 'its current review');
    const exit = await exited;
    assert.strictEqual(exit.signal, 'SIGTERM', 'the reviewer must receive SIGTERM');
    assert.strictEqual(fs.existsSync(path.join(sb.instances, 'reviewer.restart')), false, 'a reviewer writes no restart marker');
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(sb.dir, { recursive: true, force: true });
  }
});

test('a pid file naming another process is refused with the reason and not signalled', async () => {
  const sb = reviewerSandbox();
  const other = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    await reviewerSettle();
    fs.writeFileSync(path.join(sb.pids, 'reviewer.pid'), String(other.pid));
    const { status, out } = runReviewerScript(sb, 'reviewer');
    assert.strictEqual(status, 1);
    assert.strictEqual(out.ok, false);
    assert.match(out.error, /is not review-runner\.sh reviewer/);
    assert.strictEqual(other.exitCode, null, 'the other process must still be alive');
    assert.strictEqual(other.signalCode, null, 'the other process must not be signalled');
  } finally {
    other.kill('SIGKILL');
    fs.rmSync(sb.dir, { recursive: true, force: true });
  }
});

test('a bad lane name is refused', () => {
  const sb = reviewerSandbox();
  try {
    for (const lane of ['foo', 'reviewer-x/../y', 'review-runner']) {
      const { status, out } = runReviewerScript(sb, lane);
      assert.strictEqual(status, 1, lane);
      assert.strictEqual(out.ok, false, lane);
    }
  } finally {
    fs.rmSync(sb.dir, { recursive: true, force: true });
  }
});
