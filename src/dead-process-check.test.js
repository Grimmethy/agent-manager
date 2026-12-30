'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

process.env.AGENT_MANAGER_LOCAL_GPU = '3090'; // lane ids: worker-3090 (+ worker-p40 when the P40 vars are set) -- src/lanes.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { deadProcessCheck, restartTargetFor } = require('./dead-process-check.js');

function tempInstancesDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dead-process-check-test-'));
}

function tempPidDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dc-pids-'));
}

// Global teardown: acceptance requires no .pid / cooldown / heartbeat leftovers in the
// OS temp dir after the suite completes. Most tests above don't rmSync their own temp
// dir, so on exit sweep everything this file's helpers created (by their two mkdtemp
// prefixes) to guarantee that.
const { findOrphanedModelCallProcesses: findOrphans, killSurvivingDraftChild: killDraftChild, isDraftRunnerArgv, readProcArgv, killLogLine } = require('./dead-process-check.js');

function argvMap(map) { return (pid) => (Object.prototype.hasOwnProperty.call(map, pid) ? map[pid] : null); }
const noEnv = () => '';
function recorder() {
  const calls = [];
  const logs = [];
  return { calls, logs, kill: (pid, sig) => calls.push([pid, sig]), log: (line) => { logs.push(line); return true; } };
}

test('an orphaned node local-draft.js with no live worker is selected as an orphan', () => {
  const procs = [{ pid: 500, ppid: 1, cmd: 'node /x/src/local-draft.js /tmp/d.json' }];
  const orphans = findOrphans({ listProcesses: () => procs, instancesDir: tempInstancesDir(), readEnviron: noEnv, readArgv: argvMap({ 500: ['node', '/x/src/local-draft.js', '/tmp/d.json'] }) });
  assert.deepEqual(orphans.map((o) => o.pid), [500]);
});

test('node options before the script still match as the draft runner', () => {
  const procs = [{ pid: 501, ppid: 1, cmd: 'node --max-old-space-size=4096 /x/src/local-draft.js d.json' }];
  const orphans = findOrphans({ listProcesses: () => procs, instancesDir: tempInstancesDir(), readEnviron: noEnv, readArgv: argvMap({ 501: ['node', '--max-old-space-size=4096', '/x/src/local-draft.js', 'd.json'] }) });
  assert.deepEqual(orphans.map((o) => o.pid), [501]);
});

test('commands that only mention local-draft.js (merge reason, git diff, vim, node --test) are not orphans', () => {
  const procs = [
    { pid: 601, ppid: 1, cmd: 'bash merge_ready.sh --reason fix local-draft.js crash' },
    { pid: 602, ppid: 1, cmd: 'git diff -- src/local-draft.js' },
    { pid: 603, ppid: 1, cmd: 'vim src/local-draft.js' },
    { pid: 604, ppid: 1, cmd: 'node --test src/local-draft.js' },
  ];
  const argv = {
    601: ['bash', 'merge_ready.sh', '--reason', 'fix local-draft.js crash'],
    602: ['git', 'diff', '--', 'src/local-draft.js'],
    603: ['vim', 'src/local-draft.js'],
    604: ['node', '--test', 'src/local-draft.js'],
  };
  const orphans = findOrphans({ listProcesses: () => procs, instancesDir: tempInstancesDir(), readEnviron: noEnv, readArgv: argvMap(argv) });
  assert.deepEqual(orphans, []);
  assert.equal(isDraftRunnerArgv(['node', '--test', 'src/local-draft.js']), false);
});

test('a draft runner with a live worker heartbeat or live worker ancestor is protected', () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 500 });
  const procs = [{ pid: 500, ppid: 1, cmd: 'node /x/bin/worker' }, { pid: 501, ppid: 500, cmd: 'node /x/src/local-draft.js' }];
  const orphans = findOrphans({ listProcesses: () => procs, instancesDir: dir, readEnviron: noEnv, readArgv: argvMap({ 501: ['node', '/x/src/local-draft.js'] }) });
  assert.deepEqual(orphans, []);
});

test('a dry-run draft runner is never reported as an orphan', () => {
  const procs = [{ pid: 502, ppid: 1, cmd: 'node /x/src/local-draft.js' }];
  const orphans = findOrphans({ listProcesses: () => procs, instancesDir: tempInstancesDir(), readEnviron: () => 'PATH=x\0AGENT_MANAGER_DRY_RUN=1', readArgv: argvMap({ 502: ['node', '/x/src/local-draft.js'] }) });
  assert.deepEqual(orphans, []);
});

test('unreadable argv is never selected as an orphan nor killed', () => {
  const procs = [{ pid: 500, ppid: 1, cmd: 'node /x/src/local-draft.js' }];
  assert.deepEqual(findOrphans({ listProcesses: () => procs, instancesDir: tempInstancesDir(), readEnviron: noEnv, readArgv: argvMap({}) }), []);
  const r = recorder();
  const killed = killDraftChild({ heartbeatPid: 600, listProcesses: () => [{ pid: 600, ppid: 1, cmd: 'bash w.sh' }, { pid: 700, ppid: 600, cmd: 'node /x/local-draft.js' }], sleepMs: 0, readArgv: argvMap({}), kill: r.kill, isAlive: () => false, log: r.log });
  assert.deepEqual(killed, []);
  assert.deepEqual(r.calls, []);
});

test('killSurvivingDraftChild kills only the real draft child, logs one line, and leaves merge and git processes alone', () => {
  const r = recorder();
  const procs = [
    { pid: 600, ppid: 1, cmd: 'bash local-worker.sh' },
    { pid: 700, ppid: 600, cmd: 'node /x/src/local-draft.js d.json' },
    { pid: 800, ppid: 600, cmd: 'bash merge_ready.sh --reason local-draft.js' },
    { pid: 801, ppid: 800, cmd: 'node --test src/local-draft.js' },
  ];
  const argv = {
    700: ['node', '/x/src/local-draft.js', 'd.json'],
    800: ['bash', 'merge_ready.sh', '--reason', 'local-draft.js'],
    801: ['node', '--test', 'src/local-draft.js'],
  };
  const killed = killDraftChild({ heartbeatPid: 600, listProcesses: () => procs, sleepMs: 0, readArgv: argvMap(argv), kill: r.kill, isAlive: () => false, log: r.log });
  assert.deepEqual(killed, [700]);
  assert.deepEqual(r.calls, [[700, 'SIGTERM']]);
  assert.equal(r.logs.length, 1);
  assert.match(r.logs[0], /pid=700 /);
});

test('a draft child that survives SIGTERM is escalated to SIGKILL, with one log line per signal', () => {
  const r = recorder();
  killDraftChild({ heartbeatPid: 600, listProcesses: () => [{ pid: 600, ppid: 1, cmd: 'bash w.sh' }, { pid: 700, ppid: 600, cmd: 'node /x/local-draft.js' }], sleepMs: 0, readArgv: argvMap({ 700: ['node', '/x/local-draft.js'] }), kill: r.kill, isAlive: () => true, log: r.log });
  assert.deepEqual(r.calls, [[700, 'SIGTERM'], [700, 'SIGKILL']]);
  assert.equal(r.logs.length, 2);
});

test('no log line means no kill', () => {
  const r = recorder();
  const killed = killDraftChild({ heartbeatPid: 600, listProcesses: () => [{ pid: 600, ppid: 1, cmd: 'bash w.sh' }, { pid: 700, ppid: 600, cmd: 'node /x/local-draft.js' }], sleepMs: 0, readArgv: argvMap({ 700: ['node', '/x/local-draft.js'] }), kill: r.calls.push.bind(r.calls) && r.kill, isAlive: () => false, log: () => false });
  assert.deepEqual(killed, []);
  assert.deepEqual(r.calls, []);
});

test('killLogLine cuts argv to 160 characters and carries pid and parent', () => {
  const line = killLogLine({ pid: 1, ppid: 2, argv: ['node', 'x'.repeat(300)], reason: 'r' });
  assert.match(line, /pid=1 ppid=2 /);
  assert.ok(line.split('argv=')[1].length <= 160);
});

test('readProcArgv splits cmdline at NUL and returns null when unreadable or empty', () => {
  assert.deepEqual(readProcArgv(42, () => 'node\0/x/local-draft.js\0'), ['node', '/x/local-draft.js']);
  assert.equal(readProcArgv(42, () => { throw new Error('ENOENT'); }), null);
  assert.equal(readProcArgv(42, () => ''), null);
});

// Zombie-threshold boundaries (mutant-kill tests, change-review-fix-ac-86). A live worker whose
// heartbeat is stale for exactly the general zombie threshold IS a zombie (`>=`); one second
// short of it is not. A slow lane (worker-p40) one second short of its own, longer threshold
// is not a zombie either.
test('a live worker stale for exactly WORKER_ZOMBIE_THRESHOLD_SECONDS is restarted as a zombie (boundary is inclusive)', async () => {
  const { WORKER_ZOMBIE_THRESHOLD_SECONDS } = require('./heartbeat-thresholds.js');
  const dir = tempInstancesDir();
  const now = Date.now();
  writeHeartbeat(dir, 'worker-3090', { pid: process.pid, daemonPid: process.pid, lastHeartbeat: new Date(now - WORKER_ZOMBIE_THRESHOLD_SECONDS * 1000).toISOString() });
  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath: path.join(dir, '.watchdog-restart-cooldown.json'), now });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].instanceId, 'worker-3090');
  assert.equal(actions[0].action, 'restart-after-kill');
});

test('a live worker stale for one second under WORKER_ZOMBIE_THRESHOLD_SECONDS is not a zombie', async () => {
  const { WORKER_ZOMBIE_THRESHOLD_SECONDS } = require('./heartbeat-thresholds.js');
  const dir = tempInstancesDir();
  const now = Date.now();
  writeHeartbeat(dir, 'worker-3090', { pid: process.pid, daemonPid: process.pid, lastHeartbeat: new Date(now - (WORKER_ZOMBIE_THRESHOLD_SECONDS - 1) * 1000).toISOString() });
  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath: path.join(dir, '.watchdog-restart-cooldown.json'), now });
  assert.deepEqual(actions, []);
});

test('a slow lane (worker-p40) stale one second under its slow threshold is not a zombie', async () => {
  const dir = tempInstancesDir();
  const now = Date.now();
  const slowThreshold = 3840; // WORKER_ZOMBIE_THRESHOLD_SECONDS_SLOW in src/dead-process-check.js
  writeHeartbeat(dir, 'worker-p40', { pid: process.pid, daemonPid: process.pid, lastHeartbeat: new Date(now - (slowThreshold - 1) * 1000).toISOString() });
  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath: path.join(dir, '.watchdog-restart-cooldown.json'), now });
  assert.deepEqual(actions, []);
});

process.once('exit', () => {
  for (const prefix of ['dead-process-check-test-', 'dc-pids-']) {
    let entries;
    try { entries = fs.readdirSync(os.tmpdir()); } catch (e) { return; }
    for (const entry of entries) {
      if (entry.startsWith(prefix)) {
        try { fs.rmSync(path.join(os.tmpdir(), entry), { recursive: true, force: true }); } catch (e) { /* best effort */ }
      }
    }
  }
});

function writeHeartbeat(dir, instanceId, overrides = {}) {
  const hb = {
    instanceId, pid: process.pid, model: 'ornith:35b', status: 'idle',
    currentTaskId: null, currentPass: null, lastHeartbeat: new Date().toISOString(), stateSince: new Date().toISOString(),
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, `${instanceId}.json`), JSON.stringify(hb));
}

test('a dot-prefixed state file (.active-local-model.json shape) is never mistaken for a dead worker', async () => {
  const dir = tempInstancesDir();
  // Real, healthy heartbeat for worker-p40.
  writeHeartbeat(dir, 'worker-p40');
  // The model-swap-guard's own state file: has `instanceId` matching a real worker, but no
  // lastHeartbeat/pid -- exactly the shape that used to produce a NaN age and a false
  // "process confirmed gone" verdict.
  fs.writeFileSync(path.join(dir, '.active-local-model.json'), JSON.stringify({
    instanceId: 'worker-p40', model: 'qwen3.8:27b-q4_K_M', tier: 'high', updatedAt: new Date().toISOString(),
  }));
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
  assert.deepEqual(actions, []);
});

test('the watchdog cooldown file itself (keyed by instanceId, no top-level instanceId field) is silently skipped, not flagged', async () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090');
  fs.writeFileSync(path.join(dir, '.watchdog-restart-cooldown.json'), JSON.stringify({ 'worker-3090': Date.now() }));
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
  assert.deepEqual(actions, []);
});

test('a genuinely dead worker (pid gone, stale heartbeat) still produces a restart action', async () => {
  const dir = tempInstancesDir();
  const longDeadPid = 999999; // astronomically unlikely to be a real live pid in the test sandbox
  const staleTime = new Date(Date.now() - 400_000).toISOString(); // > 300s STALE_HEARTBEAT_SECONDS
  writeHeartbeat(dir, 'worker-3090', { pid: longDeadPid, lastHeartbeat: staleTime });
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].instanceId, 'worker-3090');
  assert.equal(actions[0].action, 'restart');
  assert.match(actions[0].reason, /process confirmed gone/);
});

test('flag and restart actions carry the instance lastHeartbeat as a heartbeat field, or empty string when absent', async () => {
  const dir = tempInstancesDir();
  const staleTime = new Date(Date.now() - 400_000).toISOString();
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');
  // restart: a dead lane worker with a stale heartbeat
  writeHeartbeat(dir, 'worker-3090', { pid: 999999, lastHeartbeat: staleTime });
  // flag: a dead instance no restart rule matches
  writeHeartbeat(dir, 'mystery-node', { pid: 999999, lastHeartbeat: staleTime });
  // flag: a dead instance with no lastHeartbeat at all
  const noHb = { instanceId: 'nameless-node', pid: 999999, status: 'idle' };
  fs.writeFileSync(path.join(dir, 'nameless-node.json'), JSON.stringify(noHb));

  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
  const byId = Object.fromEntries(actions.map((a) => [a.instanceId, a]));
  assert.equal(byId['worker-3090'].action, 'restart');
  assert.equal(byId['worker-3090'].heartbeat, staleTime);
  assert.equal(byId['mystery-node'].action, 'flag');
  assert.equal(byId['mystery-node'].heartbeat, staleTime);
  assert.equal(byId['nameless-node'].action, 'flag');
  assert.equal(byId['nameless-node'].heartbeat, '');
});

// Regression, 2026-09-15: root-caused live from a real duplicate worker-3090 (pids 205693
// and 1198141 both running). heartbeat.js's writeHeartbeatFile overwrites plain `pid`
// with the in-flight local-draft.js child's OWN pid during a real call -- if that child
// has since exited (call finished, crashed) while the heartbeat is stale, `pid` alone
// looks dead even though the real daemon (daemonPid) is still alive and about to write
// a fresh heartbeat. Liveness must be judged against daemonPid when present, or this
// fires a needless 'restart' that queue-watcher.sh spawns with no recheck, producing a
// second live daemon under the same instanceId.
test('a stale heartbeat whose pid (a since-exited call child) looks dead is NOT restarted when daemonPid is still alive', async () => {
  const dir = tempInstancesDir();
  const longDeadChildPid = 999999; // the exited local-draft.js child -- astronomically unlikely to be live.
  const staleTime = new Date(Date.now() - 400_000).toISOString(); // > 300s STALE_HEARTBEAT_SECONDS
  writeHeartbeat(dir, 'worker-3090', { pid: longDeadChildPid, daemonPid: process.pid, lastHeartbeat: staleTime });
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
  assert.deepEqual(actions, []);
});

// restartTargetFor's P40 env (2026-09-07, Grimmethy: "the p40 has 2 tasks running on it
// and the gtx is idle" -- root-caused live: a watchdog-restarted worker-p40 process was
// found actually running with LOCAL_MODEL=qwen3.8:27b-q4_K_M, the HOST's model, because
// this restart path never carried launch.sh's own OLLAMA_URL/LOCAL_MODEL wrapping for
// this lane). Mutates/restores process.env directly (not a mocked getter) since
// restartTargetFor reads it the same simple way production code does.

test('restartTargetFor: worker-p40 carries the P40 env when both AGENT_MANAGER_P40_* vars are set', () => {
  const prevUrl = process.env.AGENT_MANAGER_P40_OLLAMA_URL;
  const prevModel = process.env.AGENT_MANAGER_P40_MODEL;
  process.env.AGENT_MANAGER_P40_OLLAMA_URL = 'http://192.168.122.29:11434';
  process.env.AGENT_MANAGER_P40_MODEL = 'qwen3.8-p40:27b-q4_K_M';
  try {
    const target = restartTargetFor('worker-p40');
    assert.deepEqual(target.env, {
      OLLAMA_URL: 'http://192.168.122.29:11434',
      LOCAL_MODEL: 'qwen3.8-p40:27b-q4_K_M',
      AGENT_MANAGER_GPU_YIELD_APPS: '',
    });
  } finally {
    if (prevUrl === undefined) delete process.env.AGENT_MANAGER_P40_OLLAMA_URL; else process.env.AGENT_MANAGER_P40_OLLAMA_URL = prevUrl;
    if (prevModel === undefined) delete process.env.AGENT_MANAGER_P40_MODEL; else process.env.AGENT_MANAGER_P40_MODEL = prevModel;
  }
});

// 2026-09-07 follow-up (Grimmethy: "let's disable the p40 until I can get a fan on it"
// -- the card was found thermally throttling, see agent-manager.env's own comment on the
// incident): when the P40 env is not configured at all, restartTargetFor now refuses to
// restart worker-p40/worker-p40 entirely (returns null, same as an
// unrecognized instanceId) rather than the earlier behavior of still restarting it
// WITHOUT the P40 env -- that earlier behavior was itself the original bug this file's
// other tests cover (silently falling back to the host GPU); simply omitting the env
// still let a "disabled" P40 lane get resurrected onto the wrong GPU the moment its
// heartbeat went stale.
test('restartTargetFor: refuses to restart worker-p40 at all when the P40 vars are not configured (deliberately disabled)', () => {
  const prevUrl = process.env.AGENT_MANAGER_P40_OLLAMA_URL;
  const prevModel = process.env.AGENT_MANAGER_P40_MODEL;
  delete process.env.AGENT_MANAGER_P40_OLLAMA_URL;
  delete process.env.AGENT_MANAGER_P40_MODEL;
  try {
    assert.equal(restartTargetFor('worker-p40'), null);
  } finally {
    if (prevUrl !== undefined) process.env.AGENT_MANAGER_P40_OLLAMA_URL = prevUrl;
    if (prevModel !== undefined) process.env.AGENT_MANAGER_P40_MODEL = prevModel;
  }
});

test('restartTargetFor: refuses to restart worker-p40 when only ONE of the two P40 vars is set (partial config, same as unconfigured)', () => {
  const prevUrl = process.env.AGENT_MANAGER_P40_OLLAMA_URL;
  const prevModel = process.env.AGENT_MANAGER_P40_MODEL;
  process.env.AGENT_MANAGER_P40_OLLAMA_URL = 'http://192.168.122.29:11434';
  delete process.env.AGENT_MANAGER_P40_MODEL;
  try {
    assert.equal(restartTargetFor('worker-p40'), null);
  } finally {
    if (prevUrl === undefined) delete process.env.AGENT_MANAGER_P40_OLLAMA_URL; else process.env.AGENT_MANAGER_P40_OLLAMA_URL = prevUrl;
    if (prevModel !== undefined) process.env.AGENT_MANAGER_P40_MODEL = prevModel;
  }
});

test('restartTargetFor: an ordinary worker (worker-3090, worker-p40) never carries a P40 env, even when the P40 vars happen to be set', () => {
  const prevUrl = process.env.AGENT_MANAGER_P40_OLLAMA_URL;
  const prevModel = process.env.AGENT_MANAGER_P40_MODEL;
  process.env.AGENT_MANAGER_P40_OLLAMA_URL = 'http://192.168.122.29:11434';
  process.env.AGENT_MANAGER_P40_MODEL = 'qwen3.8-p40:27b-q4_K_M';
  try {
    assert.equal('env' in restartTargetFor('worker-3090'), false);
    assert.equal('env' in restartTargetFor('reviewer'), false);
  } finally {
    if (prevUrl === undefined) delete process.env.AGENT_MANAGER_P40_OLLAMA_URL; else process.env.AGENT_MANAGER_P40_OLLAMA_URL = prevUrl;
    if (prevModel === undefined) delete process.env.AGENT_MANAGER_P40_MODEL; else process.env.AGENT_MANAGER_P40_MODEL = prevModel;
  }
});

test('deadProcessCheck: a dead worker-p40\'s emitted restart action includes the P40 env end-to-end', async () => {
  const prevUrl = process.env.AGENT_MANAGER_P40_OLLAMA_URL;
  const prevModel = process.env.AGENT_MANAGER_P40_MODEL;
  process.env.AGENT_MANAGER_P40_OLLAMA_URL = 'http://192.168.122.29:11434';
  process.env.AGENT_MANAGER_P40_MODEL = 'qwen3.8-p40:27b-q4_K_M';
  try {
    const dir = tempInstancesDir();
    const staleTime = new Date(Date.now() - 400_000).toISOString();
    writeHeartbeat(dir, 'worker-p40', { pid: 999999, lastHeartbeat: staleTime });
    const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

    const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
    assert.equal(actions.length, 1);
    assert.equal(actions[0].instanceId, 'worker-p40');
    assert.deepEqual(actions[0].env, {
      OLLAMA_URL: 'http://192.168.122.29:11434',
      LOCAL_MODEL: 'qwen3.8-p40:27b-q4_K_M',
      AGENT_MANAGER_GPU_YIELD_APPS: '',
    });
  } finally {
    if (prevUrl === undefined) delete process.env.AGENT_MANAGER_P40_OLLAMA_URL; else process.env.AGENT_MANAGER_P40_OLLAMA_URL = prevUrl;
    if (prevModel === undefined) delete process.env.AGENT_MANAGER_P40_MODEL; else process.env.AGENT_MANAGER_P40_MODEL = prevModel;
  }
});

// Regression, 2026-08-23: caught live -- local-client.js's majorityVote() fix (a single
// vote's hard failure no longer aborts the whole review) raised the reviewer's real
// worst-case single-review duration to ~1440s (3 votes * up to 2 attempts each * 240s
// ceiling), which the OLD 1200s WORKER_ZOMBIE_THRESHOLD_SECONDS would have started
// SIGKILL-ing mid-legitimate-retry -- the exact same failure mode this file's own header
// comment documents happening to draft's worst case in 2026-08-16 before that value was
// last raised. A reviewer instance whose pid is alive and stuck on the SAME task for
// 1440s must NOT be flagged as a zombie.
test('a reviewer stuck "working" the SAME task for review\'s real worst-case duration (~1440s, 6 sequential majorityVote attempts) is NOT flagged as a zombie', async () => {
  const dir = tempInstancesDir();
  const stuckTime = new Date(Date.now() - 1440_000).toISOString(); // 24 min -- review's real worst case
  writeHeartbeat(dir, 'reviewer', { status: 'working', currentTaskId: 'some-task', lastHeartbeat: stuckTime, stateSince: stuckTime });
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
  assert.deepEqual(actions, [], 'still comfortably within the real worst-case chain -- must not be treated as a hung/zombie process');
});

// 2026-09-11, root-caused live ("p40 is entirely blocked by ollama timeouts"): paired
// with local-client.js's P40_PER_CALL_TIMEOUT_CEILING_MS (900s) -- draft's 4-call chain
// at 900s/call is 3600s worst case for the P40 lane specifically, well past the general
// 1680s threshold. Same failure mode this file's own header documents for the 240s/1200s
// case: raising a lane's per-call ceiling without raising its zombie threshold in
// lockstep means the watchdog SIGKILLs a legitimately still-generating worker mid-call.
test('a worker-p40 stuck "working" the SAME task for the P40 lane\'s real worst-case duration (~3600s, 4 sequential 900s calls) is NOT flagged as a zombie', async () => {
  const dir = tempInstancesDir();
  const stuckTime = new Date(Date.now() - 3600_000).toISOString(); // 60 min -- the P40 lane's real worst case
  writeHeartbeat(dir, 'worker-p40', { status: 'working', currentTaskId: 'some-task', lastHeartbeat: stuckTime, stateSince: stuckTime });
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
  assert.deepEqual(actions, [], 'still within the P40 lane\'s real worst-case chain -- must not be treated as a hung/zombie process');
});

test('a worker-p40 past the P40 lane\'s scaled threshold (3840s) IS flagged as a zombie -- the exception is not unlimited', async () => {
  const prevUrl = process.env.AGENT_MANAGER_P40_OLLAMA_URL;
  const prevModel = process.env.AGENT_MANAGER_P40_MODEL;
  process.env.AGENT_MANAGER_P40_OLLAMA_URL = 'http://192.168.122.29:11434';
  process.env.AGENT_MANAGER_P40_MODEL = 'qwen3.8-p40:27b-q4_K_M';
  try {
    const dir = tempInstancesDir();
    const staleTime = new Date(Date.now() - 3900_000).toISOString(); // past 3840s
    writeHeartbeat(dir, 'worker-p40', { status: 'working', currentTaskId: 'some-task', lastHeartbeat: staleTime, stateSince: staleTime, pid: process.pid });
    const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

    const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
    assert.equal(actions.length, 1);
    assert.equal(actions[0].instanceId, 'worker-p40');
    assert.equal(actions[0].action, 'restart-after-kill');
  } finally {
    if (prevUrl === undefined) delete process.env.AGENT_MANAGER_P40_OLLAMA_URL; else process.env.AGENT_MANAGER_P40_OLLAMA_URL = prevUrl;
    if (prevModel === undefined) delete process.env.AGENT_MANAGER_P40_MODEL; else process.env.AGENT_MANAGER_P40_MODEL = prevModel;
  }
});

// A non-P40 worker at the SAME 3600s age it takes to clear the P40's own longer threshold
// must still be flagged -- confirms the exception is scoped to the two P40 instanceIds,
// not a global change to WORKER_ZOMBIE_THRESHOLD_SECONDS.
test('a worker-3090 stuck for the P40 lane\'s worst-case duration (3600s) IS still flagged as a zombie -- the exception does not leak to other lanes', async () => {
  const dir = tempInstancesDir();
  const stuckTime = new Date(Date.now() - 3600_000).toISOString();
  writeHeartbeat(dir, 'worker-3090', { status: 'working', currentTaskId: 'some-task', lastHeartbeat: stuckTime, stateSince: stuckTime, pid: process.pid });
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].instanceId, 'worker-3090');
  assert.equal(actions[0].action, 'restart-after-kill');
});

test('a healthy, recently-updated worker heartbeat produces no action', async () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'reviewer');
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
  assert.deepEqual(actions, []);
});

// --- findOrphanedModelCallProcesses (2026-08-24, pipeline hardening: "that going
// looking needs to be an automated process"; CORRECTED 2026-08-26 after an 8.5-hour
// live incident -- see dead-process-check.js's own comment on this function. The old
// `ppid === 1` heuristic never fired once during that whole incident: this box runs
// under a `systemd --user` session, which acts as its own subreaper, so orphans land on
// some session-scope process instead of true init -- confirmed live via `ps -ejH`, every
// stuck child's ppid was a non-1, itself-since-dead reaper pid. The fix cross-references
// against currently-tracked worker heartbeat pids instead of assuming any specific
// numeric ppid -- these tests now exercise THAT contract.) ------------------------------
const { findOrphanedModelCallProcesses } = require('./dead-process-check.js');

test('flags a local-draft.js process whose ppid matches no currently-live worker heartbeat (e.g. reparented to pid 1)', () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 555 }); // the REAL, current worker-3090 -- a different pid than the orphan's ppid below.
  const listProcesses = () => [
    { pid: 100, ppid: 1, cmd: 'node /repo/src/local-draft.js /repo/queue/drafting/worker-3090/some-task.json' },
  ];
  const orphans = findOrphanedModelCallProcesses({ listProcesses, instancesDir: dir, readEnviron: () => '', readArgv: () => ['node', '/repo/src/local-draft.js', '/repo/queue/drafting/worker-3090/some-task.json'] });
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].pid, 100);
});

// Regression, 2026-08-26: the exact live-incident shape -- a stuck child's ppid was
// NEITHER 1 nor the current worker's real pid (it was a now-dead intermediate reaper).
// The old ppid===1 check would have missed this entirely.
test('flags a local-draft.js process whose ppid is a non-1, non-worker pid (reparented to a now-dead session reaper, not init)', () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 555 });
  const listProcesses = () => [
    { pid: 100, ppid: 902699, cmd: 'node /repo/src/local-draft.js /repo/queue/drafting/worker-3090/some-task.json' },
  ];
  const orphans = findOrphanedModelCallProcesses({ listProcesses, instancesDir: dir, readEnviron: () => '', readArgv: () => ['node', '/repo/src/local-draft.js', '/repo/queue/drafting/worker-3090/some-task.json'] });
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].pid, 100);
});

test('does not flag a local-draft.js process whose parent IS the currently-live worker recorded in its own heartbeat', () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 555 });
  const listProcesses = () => [
    { pid: 100, ppid: 555, cmd: 'node /repo/src/local-draft.js /repo/queue/drafting/worker-3090/some-task.json' },
  ];
  const orphans = findOrphanedModelCallProcesses({ listProcesses, instancesDir: dir });
  assert.deepEqual(orphans, []);
});

// Regression, 2026-08-26 (same day, second incident): the fix above was ITSELF broken --
// it only checked the IMMEDIATE ppid, but a worker invokes local-draft.js via bash
// `$(...)` command substitution, which always forks an intermediate subshell. The node
// process's real ppid is that ephemeral subshell's pid, never the worker's own heartbeat
// pid -- so the direct-parent check flagged every legitimate in-flight call as an orphan
// and got it killed mid-run. Confirmed live on this exact box. Fix: walk the whole
// ancestor chain, not just the immediate parent.
test('does not flag a local-draft.js process reached through an intermediate command-substitution subshell', () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 555 });
  const listProcesses = () => [
    { pid: 555, ppid: 1, cmd: 'bash local-worker.sh worker-3090' },
    { pid: 700, ppid: 555, cmd: 'bash -c node /repo/src/local-draft.js ...' }, // the subshell $(...) forks
    { pid: 100, ppid: 700, cmd: 'node /repo/src/local-draft.js /repo/queue/drafting/worker-3090/some-task.json' },
  ];
  const orphans = findOrphanedModelCallProcesses({ listProcesses, instancesDir: dir });
  assert.deepEqual(orphans, []);
});

// Regression, 2026-08-26 (third pass, same day): src/heartbeat.js's writeHeartbeatFile,
// called from INSIDE local-draft.js during its own plan/implement passes, overwrites the
// heartbeat's pid field with the CHILD's own process.pid (for queued/working status), not
// the daemon's -- so for most of a real call's life the "live worker pid" IS the exact
// process being checked, not an ancestor of it. Confirmed live: instances/worker-
// reasoning.json's recorded pid matched the running local-draft.js process's own pid
// exactly, sampled repeatedly while a draft call was actively in progress.
test('does not flag a local-draft.js process whose OWN pid is the live worker heartbeat pid (heartbeat.js self-write during an active call)', () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-p40', { pid: 100 }); // heartbeat.js overwrote this to the child's own pid mid-call.
  const listProcesses = () => [
    { pid: 555, ppid: 1, cmd: 'bash local-worker.sh worker-p40' },
    { pid: 700, ppid: 555, cmd: 'bash local-worker.sh worker-p40' }, // command-substitution subshell, still showing the parent's own argv pre-exec.
    { pid: 100, ppid: 700, cmd: 'node /repo/src/local-draft.js /repo/queue/drafting/worker-p40/some-task.json' },
  ];
  const orphans = findOrphanedModelCallProcesses({ listProcesses, instancesDir: dir });
  assert.deepEqual(orphans, []);
});

test('still flags a genuine orphan reached through a dead intermediate process (chain never reaches a live worker)', () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 555 });
  const listProcesses = () => [
    { pid: 902699, ppid: 1, cmd: 'session-scope-manager' }, // the now-dead reaper, still present this ps snapshot
    { pid: 100, ppid: 902699, cmd: 'node /repo/src/local-draft.js /repo/queue/drafting/worker-3090/some-task.json' },
  ];
  const orphans = findOrphanedModelCallProcesses({ listProcesses, instancesDir: dir, readEnviron: () => '', readArgv: () => ['node', '/repo/src/local-draft.js', '/repo/queue/drafting/worker-3090/some-task.json'] });
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].pid, 100);
});

test('does not flag an unrelated process with no matching worker -- only local-draft.js matters', () => {
  const dir = tempInstancesDir();
  const listProcesses = () => [
    { pid: 100, ppid: 1, cmd: 'node /repo/src/dead-process-check.js' },
    { pid: 101, ppid: 1, cmd: 'sshd: some-unrelated-daemon' },
  ];
  const orphans = findOrphanedModelCallProcesses({ listProcesses, instancesDir: dir });
  assert.deepEqual(orphans, []);
});

test('returns an empty list (never throws) when `ps` itself fails', () => {
  const dir = tempInstancesDir();
  const listProcesses = () => { throw new Error('ps: command not found'); };
  assert.doesNotThrow(() => findOrphanedModelCallProcesses({ listProcesses, instancesDir: dir }));
  assert.deepEqual(findOrphanedModelCallProcesses({ listProcesses, instancesDir: dir }), []);
});

test('returns an empty list (never throws) when instancesDir itself is unreadable', () => {
  const listProcesses = () => [
    { pid: 100, ppid: 1, cmd: 'node /repo/src/local-draft.js /repo/queue/drafting/worker-3090/some-task.json' },
  ];
  assert.doesNotThrow(() => findOrphanedModelCallProcesses({ listProcesses, instancesDir: '/no/such/dir' }));
});

test('returns an empty list when instancesDir is unreadable, even with a local-draft.js process present (liveness unknown, so flag nothing)', () => {
  const listProcesses = () => [
    { pid: 100, ppid: 555, cmd: 'node /repo/src/local-draft.js /repo/queue/drafting/worker-3090/some-task.json' },
  ];
  assert.deepEqual(findOrphanedModelCallProcesses({ listProcesses, instancesDir: '/no/such/dir' }), []);
});

test('returns an empty list when a heartbeat file is unparsable (its pid is unknown, so a live worker child must not be flagged)', () => {
  const dir = tempInstancesDir();
  fs.writeFileSync(path.join(dir, 'worker-3090.json'), '{not json');
  const listProcesses = () => [
    { pid: 100, ppid: 555, cmd: 'node /repo/src/local-draft.js /repo/queue/drafting/worker-3090/some-task.json' },
  ];
  assert.deepEqual(findOrphanedModelCallProcesses({ listProcesses, instancesDir: dir }), []);
});

test('flags multiple real orphans in one pass, leaving the one real live worker child alone', () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 555 });
  writeHeartbeat(dir, 'worker-p40', { pid: 777 });
  const listProcesses = () => [
    { pid: 100, ppid: 1, cmd: 'node /repo/src/local-draft.js /repo/queue/drafting/worker-3090/a.json' },
    { pid: 200, ppid: 777, cmd: 'node /repo/src/local-draft.js /repo/queue/drafting/worker-p40/b.json' }, // legitimate -- ppid matches worker-p40's real, current pid.
    { pid: 300, ppid: 999, cmd: 'node /repo/src/local-draft.js /repo/queue/drafting/worker-3090/c.json' },
  ];
  const orphans = findOrphanedModelCallProcesses({ listProcesses, instancesDir: dir, readEnviron: () => '', readArgv: () => ['node', '/repo/src/local-draft.js'] });
  assert.deepEqual(orphans.map((o) => o.pid), [100, 300]);
});

// Pidfile acceptance, per the design decision documented in dead-process-check.js's
// header: that module is the DECISION logic only -- the actual OS-level pidfile
// liveness check (whether <instanceId>.pid in the shared pids dir is still held by a
// live pid) and the kill/restart/pidfile bookkeeping live in bash (queue-watcher.sh).
// The module's contract on this boundary is therefore: given a stale heartbeat whose
// own pid is gone, emit exactly ONE 'restart' decision that carries the `pidfileName`
// the bash side needs to gate on -- NOT a `pidDir` parameter and NOT a 'flag' action
// of its own. (This test initially asserted that gate in-module and was red against
// the actual, correct-by-design implementation; rewritten to pin the real contract,
// and to spawn NO real process so no real pidfile is held by a live pid in the test
// process's view.)
test('deadProcessCheck: a stale heartbeat with a dead pid emits one restart decision carrying the pidfileName the bash-side pidfile gate keys off', async () => {
  const instancesDir = tempInstancesDir();
  const pidDir = tempPidDir(); // the shared pids dir, as the bash side would see it -- the module must decide without reading it.
  const cooldownPath = path.join(instancesDir, '.watchdog-restart-cooldown.json');
  try {
    // Exactly the shape the pre-gate watchdog would act on: stale (>300s) heartbeat
    // whose own pid is long dead. The pidfile is present for demonstration, but it is
    // deliberately held by NO live pid (no spawned process at all in this test) -- the
    // gate on its liveness is queue-watcher.sh's job, and must not affect this module.
    fs.writeFileSync(path.join(pidDir, 'worker-3090.pid'), '9999999');
    const staleTime = new Date(Date.now() - 400_000).toISOString();
    writeHeartbeat(instancesDir, 'worker-3090', { pid: 9999999, lastHeartbeat: staleTime });

    const actions = await deadProcessCheck({ instancesDir, cooldownPath, now: Date.now() });
    assert.equal(actions.length, 1);
    assert.equal(actions[0].instanceId, 'worker-3090');
    assert.equal(actions[0].action, 'restart');
    assert.match(actions[0].reason, /process confirmed gone/);
    assert.equal(actions[0].script, 'local-worker.sh');
    assert.deepEqual(actions[0].args, ['worker-3090']);
    // The handle the bash-side pidfile gate keys off:
    assert.equal(actions[0].pidfileName, 'worker-3090.pid');
    // The decision was committed: the restart cooldown was recorded, so a just-launched
    // replacement that hasn't written its first heartbeat yet won't get a double restart.
    assert.equal(fs.existsSync(cooldownPath), true);
    assert.equal(typeof JSON.parse(fs.readFileSync(cooldownPath, 'utf8'))['worker-3090'], 'number');
  } finally {
    fs.rmSync(instancesDir, { recursive: true, force: true });
    fs.rmSync(pidDir, { recursive: true, force: true });
  }
});

test('restartTargetFor: legacy lane names and undefined lanes get NO restart rule (a stale old-layout heartbeat is never resurrected)', () => {
  for (const id of ['worker-1', 'worker-reasoning', 'worker-reasoning-p40', 'worker-unknown']) {
    assert.equal(restartTargetFor(id), null, id);
  }
});

test('restartTargetFor: the host GPU lane restarts with no env (it inherits the host Ollama)', () => {
  const target = restartTargetFor('worker-3090');
  assert.equal(target.script, 'local-worker.sh');
  assert.deepEqual(target.args, ['worker-3090']);
  assert.equal(target.pidfileName, 'worker-3090.pid');
  assert.equal('env' in target, false);
});


test('findOrphanedModelCallProcesses leaves a dry-run replay (AGENT_MANAGER_DRY_RUN=1 in its environment) alone but still reports a real orphan', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphans-dryrun-'));
  const listProcesses = () => [
    { pid: 901, ppid: 1, cmd: 'node /x/src/local-draft.js /tmp/dry-run-abc/task.json' },
    { pid: 902, ppid: 1, cmd: 'node /x/src/local-draft.js /queue/drafting/worker-1/t.json' },
  ];
  const readEnviron = (pid) => (pid === 901 ? 'A=1\0AGENT_MANAGER_DRY_RUN=1\0B=2' : 'A=1\0B=2');
  const orphans = findOrphanedModelCallProcesses({ listProcesses, instancesDir: dir, readEnviron, readArgv: (pid) => (pid === 901 ? ['node', '/x/src/local-draft.js', '/tmp/dry-run-abc/task.json'] : ['node', '/x/src/local-draft.js', '/queue/drafting/worker-1/t.json']) });
  assert.deepEqual(orphans.map((o) => o.pid), [902]);
  const { isDryRunProcess } = require('./dead-process-check.js');
  assert.equal(isDryRunProcess(1, () => { throw new Error('no /proc'); }), false, 'unreadable environ = not a dry run (fail toward the old behaviour)');
});


test('restartTargetFor: a review daemon on an opted-in lane restarts as review-runner.sh with that lane\'s Ollama env; an unknown or non-opted reviewer id gets no rule', () => {
  const { restartTargetFor } = require('./dead-process-check.js');
  const saved = { u: process.env.AGENT_MANAGER_P40_OLLAMA_URL, m: process.env.AGENT_MANAGER_P40_MODEL, r: process.env.AGENT_MANAGER_P40_REVIEWER, g: process.env.AGENT_MANAGER_LOCAL_GPU, l: process.env.AGENT_MANAGER_LANES_PATH };
  Object.assign(process.env, { AGENT_MANAGER_P40_OLLAMA_URL: 'http://p40:11434', AGENT_MANAGER_P40_MODEL: 'qwen3.8-p40:27b', AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_LANES_PATH: '/nonexistent/lanes.json' });
  try {
    delete process.env.AGENT_MANAGER_P40_REVIEWER;
    assert.equal(restartTargetFor('reviewer-p40'), null, 'not opted in: no rule');
    process.env.AGENT_MANAGER_P40_REVIEWER = 'true';
    const t = restartTargetFor('reviewer-p40');
    assert.equal(t.script, 'review-runner.sh');
    assert.deepEqual(t.args, ['reviewer-p40']);
    assert.equal(t.pidfileName, 'review-runner-p40.pid');
    assert.equal(t.env.OLLAMA_URL, 'http://p40:11434');
    assert.equal(t.env.LOCAL_MODEL, 'qwen3.8-p40:27b');
    assert.equal(restartTargetFor('reviewer-nope'), null);
    assert.deepEqual(restartTargetFor('reviewer'), { script: 'review-runner.sh', args: ['reviewer'], pidfileName: 'review-runner.pid' }, 'the host reviewer is unchanged');
  } finally {
    for (const [k, v] of Object.entries({ AGENT_MANAGER_P40_OLLAMA_URL: saved.u, AGENT_MANAGER_P40_MODEL: saved.m, AGENT_MANAGER_P40_REVIEWER: saved.r, AGENT_MANAGER_LOCAL_GPU: saved.g, AGENT_MANAGER_LANES_PATH: saved.l })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

// HUB1316 (2026-12-08): a planned restart (scripts/restart-lane.sh) is restarted at once, without the 300 s stale wait.
test('planned restart: a restart marker and a gone pid yield a restart action at heartbeat age 10 s, and the marker is removed', async () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 999999, daemonPid: 999999, status: 'stopped', lastHeartbeat: new Date(Date.now() - 10_000).toISOString() });
  fs.writeFileSync(path.join(dir, 'worker-3090.restart'), 'x');
  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath: path.join(dir, '.watchdog-restart-cooldown.json'), now: Date.now() });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].instanceId, 'worker-3090');
  assert.equal(actions[0].action, 'restart');
  assert.match(actions[0].reason, /planned restart/);
  assert.equal(actions[0].pidfileName, 'worker-3090.pid');
  assert.equal(fs.existsSync(path.join(dir, 'worker-3090.restart')), false, 'marker removed when the restart is emitted');
});

test('planned restart: a restarting heartbeat with no marker and a gone pid also restarts at age 10 s', async () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 999999, daemonPid: 999999, status: 'restarting', lastHeartbeat: new Date(Date.now() - 10_000).toISOString() });
  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath: path.join(dir, '.watchdog-restart-cooldown.json'), now: Date.now() });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].action, 'restart');
});

test('planned restart: a review daemon that left with a restarting heartbeat is started again at once', async () => {
  for (const id of ['reviewer']) {
    const dir = tempInstancesDir();
    writeHeartbeat(dir, id, { pid: 999999, daemonPid: 999999, status: 'restarting', lastHeartbeat: new Date(Date.now() - 10_000).toISOString() });
    const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath: path.join(dir, '.cooldown.json') });
    assert.equal(actions.length, 1);
    assert.equal(actions[0].action, 'restart');
    assert.equal(actions[0].script, 'review-runner.sh');
  }
});

test('planned restart: without the marker, a stopped heartbeat (stop.sh) aged 10 s with a gone pid is left alone', async () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 999999, daemonPid: 999999, status: 'stopped', lastHeartbeat: new Date(Date.now() - 10_000).toISOString() });
  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath: path.join(dir, '.watchdog-restart-cooldown.json'), now: Date.now() });
  assert.deepEqual(actions, []);
});

test('planned restart: while the daemon is still alive (finishing its exit) nothing happens and the marker stays', async () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: process.pid, daemonPid: process.pid, status: 'restarting', lastHeartbeat: new Date(Date.now() - 10_000).toISOString() });
  fs.writeFileSync(path.join(dir, 'worker-3090.restart'), 'x');
  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath: path.join(dir, '.watchdog-restart-cooldown.json'), now: Date.now() });
  assert.deepEqual(actions, []);
  assert.ok(fs.existsSync(path.join(dir, 'worker-3090.restart')));
});

test('planned restart: the restart cooldown still applies', async () => {
  const dir = tempInstancesDir();
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');
  writeHeartbeat(dir, 'worker-3090', { pid: 999999, daemonPid: 999999, status: 'restarting', lastHeartbeat: new Date(Date.now() - 10_000).toISOString() });
  fs.writeFileSync(cooldownPath, JSON.stringify({ 'worker-3090': Date.now() - 5_000 }));
  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
  assert.deepEqual(actions, []);
});

// --dry-run (friction 2246): a hand run for diagnosis prints the actions and writes nothing, so the watchdog's own cooldown is not started by it.
test('deadProcessCheck dryRun: the restart action is returned but no cooldown file is written; without it the file is written', async () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 999999, lastHeartbeat: new Date(Date.now() - 400_000).toISOString() });
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');
  const dry = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now(), dryRun: true });
  assert.equal(dry.length, 1);
  assert.equal(dry[0].action, 'restart');
  assert.equal(fs.existsSync(cooldownPath), false);
  const real = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
  assert.equal(real.length, 1);
  assert.equal(fs.existsSync(cooldownPath), true);
});

test('deadProcessCheck dryRun: a planned-restart marker is left in place and no draft child is killed', async () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 999999, status: 'restarting' });
  const { restartMarkerPath } = require('./dead-process-check.js');
  const marker = restartMarkerPath(dir, 'worker-3090');
  fs.writeFileSync(marker, '');
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');
  const dry = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now(), dryRun: true });
  assert.equal(dry.length, 1);
  assert.equal(fs.existsSync(marker), true, 'the marker stays');
  assert.equal(fs.existsSync(cooldownPath), false);
  await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now() });
  assert.equal(fs.existsSync(marker), false, 'the real run removes the marker');
});

test('node src/dead-process-check.js --dry-run prints the action and leaves the cooldown file out; the same run without the flag creates it', () => {
  const { spawnSync } = require('child_process');
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 999999, lastHeartbeat: new Date(Date.now() - 400_000).toISOString() });
  const env = { ...process.env, AGENT_MANAGER_INSTANCES_DIR: dir, AGENT_MANAGER_REPO_ROOT: dir, AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_LOCAL_GPU: '3090' };
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');
  const dry = spawnSync(process.execPath, [path.join(__dirname, 'dead-process-check.js'), '--dry-run'], { env, encoding: 'utf8', timeout: 60000 });
  assert.match(dry.stdout, /"action":"restart"/, dry.stdout + dry.stderr);
  assert.equal(fs.existsSync(cooldownPath), false);
  const real = spawnSync(process.execPath, [path.join(__dirname, 'dead-process-check.js')], { env, encoding: 'utf8', timeout: 60000 });
  assert.match(real.stdout, /"action":"restart"/, real.stdout + real.stderr);
  assert.equal(fs.existsSync(cooldownPath), true);
});

test('deadProcessCheck dryRun: the surviving draft child is not killed (an injected stand-in records the calls); the real run asks for it', async () => {
  const dir = tempInstancesDir();
  writeHeartbeat(dir, 'worker-3090', { pid: 999999, lastHeartbeat: new Date(Date.now() - 400_000).toISOString() });
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');
  const calls = [];
  const killDraftChild = (a) => { calls.push(a.heartbeatPid); return []; };
  await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now(), dryRun: true, killDraftChild });
  assert.deepEqual(calls, []);
  await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now(), killDraftChild });
  assert.deepEqual(calls, [999999]);
});

// Lane hot-plug ('start-missing'): a lane or reviewer that is defined but has no heartbeat file.
const { spawn, spawnSync } = require('child_process');
const { readPipelineHistory } = require('./pipeline-history.js');

const RX = { gpu: 'rx580', ollamaUrl: 'http://lane-host.test:11434', model: 'model:8b', numCtx: 16384 };

// A scratch lanes.json plus an instances dir where the host lane is already live.
function hotplugFixture(registry = [RX], extraEnv = {}) {
  const dir = tempInstancesDir();
  const pidDir = path.join(tempPidDir(), 'pids');
  fs.mkdirSync(pidDir);
  const lanesPath = path.join(dir, '.lanes.json');
  fs.writeFileSync(lanesPath, typeof registry === 'string' ? registry : JSON.stringify(registry));
  const env = { AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_LANES_PATH: lanesPath, ...extraEnv };
  const audit = [];
  writeHeartbeat(dir, 'worker-3090');
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');
  const run = (extra = {}) => deadProcessCheck({ instancesDir: dir, cooldownPath, hotplug: { env, pidDir, audit: (e) => audit.push(e) }, ...extra });
  return { dir, pidDir, env, audit, run };
}

test('a lane in lanes.json with no heartbeat yields start-missing with the lane env and one audit line', async () => {
  const f = hotplugFixture();
  const actions = await f.run();
  assert.equal(actions.length, 1);
  assert.equal(actions[0].action, 'start-missing');
  assert.equal(actions[0].instanceId, 'worker-rx580');
  assert.equal(actions[0].script, 'local-worker.sh');
  assert.equal(actions[0].pidfileName, 'worker-rx580.pid');
  assert.equal(actions[0].env.OLLAMA_URL, RX.ollamaUrl);
  assert.deepEqual(actions[0].env, restartTargetFor('worker-rx580', f.env).env);
  assert.deepEqual(f.audit, [{ action: 'start-missing', lane: 'worker-rx580', reason: 'no heartbeat' }]);
});

test('a lane added to lanes.json with a live heartbeat yields nothing', async () => {
  const f = hotplugFixture();
  writeHeartbeat(f.dir, 'worker-rx580');
  assert.deepEqual(await f.run(), []);
  assert.deepEqual(f.audit, []);
});

test('AGENT_MANAGER_LANE_HOTPLUG=off starts nothing', async () => {
  const f = hotplugFixture([RX], { AGENT_MANAGER_LANE_HOTPLUG: 'off' });
  assert.deepEqual(await f.run(), []);
  assert.deepEqual(f.audit, []);
});

test('a reviewer lane starts its reviewer too, and a missing reviewer of a live lane is started', async () => {
  const f = hotplugFixture([{ ...RX, reviewer: true }]);
  const both = await f.run({ dryRun: true });
  assert.deepEqual(both.map((a) => a.instanceId), ['worker-rx580', 'reviewer-rx580']);
  writeHeartbeat(f.dir, 'worker-rx580');
  const only = await f.run();
  assert.deepEqual(only.map((a) => [a.instanceId, a.script, a.pidfileName]), [['reviewer-rx580', 'review-runner.sh', 'review-runner-rx580.pid']]);
  assert.equal(only[0].env.OLLAMA_URL, RX.ollamaUrl);
  assert.equal(f.audit.length, 1);
});

test('a malformed lanes.json starts nothing (not even the env-defined P40 lane) and is audited once per cooldown', async () => {
  const f = hotplugFixture('[{ not json', { AGENT_MANAGER_P40_OLLAMA_URL: 'http://p40.test:11434', AGENT_MANAGER_P40_MODEL: 'model:27b' });
  assert.deepEqual(await f.run(), []);
  assert.deepEqual(await f.run(), []);
  assert.equal(f.audit.length, 1);
  assert.match(f.audit[0].reason, /malformed/);
});

test('a desired lane with no restart target is audited, not started', async () => {
  const f = hotplugFixture([]);
  const actions = await f.run({ hotplug: { env: f.env, audit: (e) => f.audit.push(e), desiredLanes: [{ id: 'worker-ghost', gpu: 'ghost' }] } });
  assert.deepEqual(actions, []);
  assert.deepEqual(f.audit, [{ action: 'skip', lane: 'worker-ghost', reason: 'no restart target for this id' }]);
});

test('no second start inside the cooldown, while the pidfile daemon is alive, or while the pipeline is stopped', async () => {
  const cooled = hotplugFixture();
  assert.equal((await cooled.run()).length, 1);
  assert.deepEqual(await cooled.run(), []);
  assert.equal(cooled.audit.length, 1);

  const running = hotplugFixture();
  const script = path.join(running.pidDir, 'local-worker.sh');
  fs.writeFileSync(script, 'sleep 30; true\n');
  const child = spawn('bash', [script, 'worker-rx580'], { stdio: 'ignore', detached: true });
  const pidfile = path.join(running.pidDir, 'worker-rx580.pid');
  try {
    fs.writeFileSync(pidfile, `${child.pid}\n`);
    assert.deepEqual(await running.run(), []);
    fs.writeFileSync(pidfile, `${process.pid}\n`); // a reused pid does not count
    assert.equal((await running.run()).length, 1);
  } finally {
    process.kill(-child.pid, 'SIGKILL');
  }

  const stopped = hotplugFixture();
  fs.writeFileSync(path.join(path.dirname(stopped.pidDir), 'pipeline-stopped'), '');
  assert.deepEqual(await stopped.run(), []);
});

// The real loop script and the real detector; the daemons are stubs, and `ps` is stubbed so the orphan sweep cannot touch this machine's processes.
test('one pass of dead-process-loop.sh starts a lane added to lanes.json: heartbeat appears, launch.sh is not run', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dead-process-check-test-'));
  const [home, pipeline, scripts, bin, logs] = ['home', 'pipeline', 'scripts', 'bin', 'logs'].map((n) => {
    fs.mkdirSync(path.join(root, n));
    return path.join(root, n);
  });
  const instances = path.join(pipeline, 'instances');
  const pids = path.join(home, '.local', 'state', 'agent-manager', 'pids');
  fs.mkdirSync(instances);
  fs.mkdirSync(pids, { recursive: true });
  writeHeartbeat(instances, 'worker-3090');
  const lanesPath = path.join(root, 'lanes.json');
  fs.writeFileSync(lanesPath, JSON.stringify([RX]));
  fs.writeFileSync(path.join(scripts, 'local-worker.sh'),
    'printf \'{"instanceId":"%s","pid":%s,"url":"%s","lastHeartbeat":"%s"}\' "$1" "$$" "$OLLAMA_URL" "$(date -u +%FT%TZ)" > "$AGENT_MANAGER_PIPELINE_DIR/instances/$1.json"\n');
  fs.writeFileSync(path.join(scripts, 'launch.sh'), `touch "${root}/launch-was-run"\n`);
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const loop = path.join(__dirname, '..', 'scripts', 'lib', 'dead-process-loop.sh');
  const res = spawnSync('bash', ['-c', 'source "$1"; dead_process_pass; wait', 'pass', loop], {
    encoding: 'utf8', timeout: 20000,
    env: {
      PATH: `${bin}:${process.env.PATH}`, HOME: home,
      SCRIPT_DIR: scripts, PACKAGE_SRC_DIR: __dirname, PID_DIR: pids, LOG_DIR: logs, HOME_LOGS: logs,
      AGENT_MANAGER_PIPELINE_DIR: pipeline, AGENT_MANAGER_REPO_ROOT: pipeline, AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_LANES_PATH: lanesPath,
    },
  });
  assert.equal(res.status, 0, res.stderr);
  const hb = JSON.parse(fs.readFileSync(path.join(instances, 'worker-rx580.json'), 'utf8'));
  assert.equal(hb.url, RX.ollamaUrl);
  assert.ok(fs.existsSync(path.join(pids, 'worker-rx580.pid')));
  assert.ok(!fs.existsSync(path.join(root, 'launch-was-run')));
  const lines = readPipelineHistory(pipeline, { type: 'lane-reconcile' });
  assert.deepEqual(lines.map((l) => [l.action, l.lane, l.reason]), [['start-missing', 'worker-rx580', 'no heartbeat']]);
});

// Lane hot-plug, stop half (FF-1/1c): a removed or disabled lane is stopped when idle; a busy lane is deferred; the host lane is never stopped; the kill switch stops nothing.
function stopFixture(extraEnv = {}) {
  const f = hotplugFixture([RX], extraEnv);
  const kills = [];
  const hotplug = { env: f.env, pidDir: f.pidDir, audit: (e) => f.audit.push(e), kill: (pid, sig) => kills.push([pid, sig]) };
  const run = () => deadProcessCheck({ instancesDir: f.dir, cooldownPath: path.join(f.dir, '.watchdog-restart-cooldown.json'), hotplug });
  return { ...f, kills, run };
}

test('stop: a removed idle lane gets SIGTERM, its heartbeat and pidfile are deleted, and a stop audit line is written', async () => {
  const f = stopFixture();
  writeHeartbeat(f.dir, 'worker-gone', { pid: 999999, status: 'idle' });
  fs.writeFileSync(path.join(f.pidDir, 'worker-gone.pid'), '999999\n');
  await f.run();
  assert.deepEqual(f.kills, [[999999, 'SIGTERM']]);
  assert.equal(fs.existsSync(path.join(f.dir, 'worker-gone.json')), false);
  assert.equal(fs.existsSync(path.join(f.pidDir, 'worker-gone.pid')), false);
  assert.ok(f.audit.some((e) => e.action === 'stop' && e.lane === 'worker-gone'));
});

test('stop: a removed busy lane is deferred, not signalled, and its files stay', async () => {
  const f = stopFixture();
  writeHeartbeat(f.dir, 'worker-gone', { pid: 999999, status: 'busy' });
  fs.writeFileSync(path.join(f.pidDir, 'worker-gone.pid'), '999999\n');
  await f.run();
  assert.deepEqual(f.kills, []);
  assert.equal(fs.existsSync(path.join(f.dir, 'worker-gone.json')), true);
  assert.equal(fs.existsSync(path.join(f.pidDir, 'worker-gone.pid')), true);
  assert.ok(f.audit.some((e) => e.action === 'deferred' && e.lane === 'worker-gone'));
});

test('stop: the host lane is never stopped, even when it is absent from lanes.json and idle', async () => {
  const f = stopFixture();
  writeHeartbeat(f.dir, 'worker-3090', { pid: 999999, status: 'idle' });
  fs.writeFileSync(path.join(f.pidDir, 'worker-3090.pid'), '999999\n');
  await f.run();
  assert.deepEqual(f.kills, []);
  assert.equal(fs.existsSync(path.join(f.dir, 'worker-3090.json')), true);
});

test('stop: AGENT_MANAGER_LANE_HOTPLUG=off stops nothing and writes no audit line', async () => {
  const f = stopFixture({ AGENT_MANAGER_LANE_HOTPLUG: 'off' });
  writeHeartbeat(f.dir, 'worker-gone', { pid: 999999, status: 'idle' });
  fs.writeFileSync(path.join(f.pidDir, 'worker-gone.pid'), '999999\n');
  await f.run();
  assert.deepEqual(f.kills, []);
  assert.equal(fs.existsSync(path.join(f.dir, 'worker-gone.json')), true);
  assert.equal(f.audit.filter((e) => e.action === 'stop' || e.action === 'deferred').length, 0);
});
