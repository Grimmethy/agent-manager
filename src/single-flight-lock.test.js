'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  acquire, release, withLock, lockFilePath, queueDirPath,
  someoneIsWaiting, dropPriorityMarker, refreshPriorityMarker, removePriorityMarker,
  discussPriorityMaxWaitMs, withTaskMoveLock, taskMoveLockKey, queueHead,
} = require('./single-flight-lock.js');

function makeInstancesDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'single-flight-lock-test-'));
}

test('acquire() backs off while .discuss-waiting/ is non-empty, then proceeds once the marker is removed', () => {
  const dir = makeInstancesDir();
  const waitDir = path.join(dir, '.discuss-waiting');
  fs.mkdirSync(waitDir);
  const marker = path.join(waitDir, 'fake-discuss-session');
  fs.writeFileSync(marker, '');

  // acquire() is synchronous (blocks the calling process), so run it in a real child
  // process and remove the marker from THIS process after a short delay -- proves the
  // child's backoff loop actually notices the marker disappearing mid-wait rather than
  // just running out its own fixed deadline.
  const child = require('child_process').spawn('node', ['-e', `
    const { acquire, release } = require(${JSON.stringify(require.resolve('./single-flight-lock.js'))});
    const start = Date.now();
    const fd = acquire(${JSON.stringify(dir)});
    process.stdout.write(String(Date.now() - start));
    release(fd);
  `]);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });

  setTimeout(() => fs.unlinkSync(marker), 1200);

  return new Promise((resolve) => {
    child.on('exit', () => {
      const elapsedMs = Number(out);
      assert.ok(elapsedMs >= 1000, `expected the child to back off for at least ~1s while the marker existed, took ${elapsedMs}ms`);
      assert.ok(elapsedMs < 6000, `expected the child to proceed well before the 8s max-wait once the marker was removed, took ${elapsedMs}ms`);
      resolve();
    });
  });
});

test('acquire() does not back off at all when .discuss-waiting/ is absent or empty', () => {
  const dir = makeInstancesDir();
  const start = Date.now();
  const fd = acquire(dir);
  const elapsedMs = Date.now() - start;
  release(fd);
  assert.ok(elapsedMs < 500, `expected no backoff with nothing waiting, took ${elapsedMs}ms`);
});

// Freshness-bounded backoff (2026-09-02): the flat 8s wall was far too short for a
// multi-turn Chat turn, so a worker reclaimed the GPU between the chat's tool-loop
// iterations and the chat starved. Now: back off while a marker is FRESH (mtime within
// DISCUSS_MARKER_FRESH_MS, kept fresh by the dashboard's refresher thread), ignore a
// stale one, sweep a minutes-old one.
test('someoneIsWaiting: fresh marker -> true; stale marker -> false; ancient marker -> swept', () => {
  const dir = makeInstancesDir();
  const waitDir = path.join(dir, '.discuss-waiting');
  fs.mkdirSync(waitDir);

  const fresh = path.join(waitDir, 'fresh');
  fs.writeFileSync(fresh, '');
  assert.equal(someoneIsWaiting(dir), true);

  const stale = path.join(waitDir, 'stale');
  fs.writeFileSync(stale, '');
  const t = Date.now() - 60_000; // 60s old -- past DISCUSS_MARKER_FRESH_MS (15s), not past the 5min sweep
  fs.utimesSync(stale, new Date(t), new Date(t));
  fs.unlinkSync(fresh);
  assert.equal(someoneIsWaiting(dir), false, 'a 60s-old marker no longer counts as an active waiter');
  assert.ok(fs.existsSync(stale), 'a merely-stale marker is left in place (not yet sweep-old)');

  const ancient = path.join(waitDir, 'ancient');
  fs.writeFileSync(ancient, '');
  const old = Date.now() - 10 * 60_000; // 10 min
  fs.utimesSync(ancient, new Date(old), new Date(old));
  someoneIsWaiting(dir);
  assert.equal(fs.existsSync(ancient), false, 'a 10-min-old marker is swept');
});

test('dropPriorityMarker / refreshPriorityMarker / removePriorityMarker round-trip', () => {
  const dir = makeInstancesDir();
  const m = dropPriorityMarker(dir);
  assert.ok(m && fs.existsSync(m));
  assert.equal(someoneIsWaiting(dir), true);

  const before = fs.statSync(m).mtimeMs;
  const past = Date.now() - 5000;
  fs.utimesSync(m, new Date(past), new Date(past));
  refreshPriorityMarker(m);
  assert.ok(fs.statSync(m).mtimeMs > before - 1000, 'refresh bumps the mtime back to now');

  removePriorityMarker(m);
  assert.equal(fs.existsSync(m), false);
  assert.equal(someoneIsWaiting(dir), false);
  removePriorityMarker(m); // idempotent, no throw
  refreshPriorityMarker(m); // gone -- no throw
});

test('acquire() with AGENT_MANAGER_PRIORITY_HOLDER set does NOT back off even with a fresh marker present', () => {
  const dir = makeInstancesDir();
  fs.mkdirSync(path.join(dir, '.discuss-waiting'));
  fs.writeFileSync(path.join(dir, '.discuss-waiting', 'someone-else'), ''); // fresh

  const child = require('child_process').spawn('node', ['-e', `
    const { acquire, release } = require(${JSON.stringify(require.resolve('./single-flight-lock.js'))});
    const start = Date.now();
    const fd = acquire(${JSON.stringify(dir)});
    process.stdout.write(String(Date.now() - start));
    release(fd);
  `], { env: { ...process.env, AGENT_MANAGER_PRIORITY_HOLDER: '1' } });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  return new Promise((resolve) => {
    child.on('exit', () => {
      assert.ok(Number(out) < 800, `the priority holder must not back off against a marker, took ${out}ms`);
      resolve();
    });
  });
});

// discussPriorityMaxWaitMs(): the ceiling is an OVERALL BACKSTOP only -- the real gate is
// marker freshness (DISCUSS_MARKER_FRESH_MS). These pin the backstop itself: the 900000ms
// (15-minute) default, the DISCUSS_PRIORITY_MAX_WAIT_SEC override (the same env var the
// agent-manager-common.sh bash twin reads), and the freshness-gated behavior of the loop.
test('discussPriorityMaxWaitMs() defaults to the 900000ms (15-minute) safety valve', () => {
  const prev = process.env.DISCUSS_PRIORITY_MAX_WAIT_SEC;
  delete process.env.DISCUSS_PRIORITY_MAX_WAIT_SEC;
  try {
    assert.equal(discussPriorityMaxWaitMs(), 900000);
  } finally {
    if (prev === undefined) delete process.env.DISCUSS_PRIORITY_MAX_WAIT_SEC;
    else process.env.DISCUSS_PRIORITY_MAX_WAIT_SEC = prev;
  }
});

test('discussPriorityMaxWaitMs() honors DISCUSS_PRIORITY_MAX_WAIT_SEC and falls back on bad values', () => {
  const prev = process.env.DISCUSS_PRIORITY_MAX_WAIT_SEC;
  try {
    process.env.DISCUSS_PRIORITY_MAX_WAIT_SEC = '60';
    assert.equal(discussPriorityMaxWaitMs(), 60000, '60s must resolve to 60000ms');
    process.env.DISCUSS_PRIORITY_MAX_WAIT_SEC = 'not-a-number';
    assert.equal(discussPriorityMaxWaitMs(), 900000, 'a non-numeric value must fall back to the default');
    process.env.DISCUSS_PRIORITY_MAX_WAIT_SEC = '-5';
    assert.equal(discussPriorityMaxWaitMs(), 900000, 'a non-positive value must fall back to the default');
  } finally {
    if (prev === undefined) delete process.env.DISCUSS_PRIORITY_MAX_WAIT_SEC;
    else process.env.DISCUSS_PRIORITY_MAX_WAIT_SEC = prev;
  }
});

test('freshness-gated: a FRESH marker holds the lane off until the ceiling, then lets it proceed', () => {
  const dir = makeInstancesDir();
  fs.mkdirSync(path.join(dir, '.discuss-waiting'));
  fs.writeFileSync(path.join(dir, '.discuss-waiting', 'active-session'), ''); // fresh mtime
  const child = require('child_process').spawn('node', ['-e', `
    const { acquire, release } = require(${JSON.stringify(require.resolve('./single-flight-lock.js'))});
    const start = Date.now();
    const fd = acquire(${JSON.stringify(dir)});
    process.stdout.write(String(Date.now() - start));
    release(fd);
  `], { env: { ...process.env, DISCUSS_PRIORITY_MAX_WAIT_SEC: '1' } });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  return new Promise((resolve) => {
    child.on('exit', () => {
      const elapsedMs = Number(out);
      assert.ok(elapsedMs >= 850, `expected a ~1s backoff while the marker stays fresh, took ${elapsedMs}ms`);
      assert.ok(elapsedMs < 5000, `expected the child to proceed soon after the ceiling, took ${elapsedMs}ms`);
      resolve();
    });
  });
});

test('freshness-gated: a STALE marker (past DISCUSS_MARKER_FRESH_MS) never backs the lane off, even with a 10s ceiling', () => {
  const dir = makeInstancesDir();
  fs.mkdirSync(path.join(dir, '.discuss-waiting'));
  const stale = path.join(dir, '.discuss-waiting', 'abandoned-session');
  fs.writeFileSync(stale, '');
  const t = Date.now() - 60_000; // 60s old: past fresh (15s), not yet sweep-age (5min)
  fs.utimesSync(stale, new Date(t), new Date(t));
  const child = require('child_process').spawn('node', ['-e', `
    const { acquire, release } = require(${JSON.stringify(require.resolve('./single-flight-lock.js'))});
    const start = Date.now();
    const fd = acquire(${JSON.stringify(dir)});
    process.stdout.write(String(Date.now() - start));
    release(fd);
  `], { env: { ...process.env, DISCUSS_PRIORITY_MAX_WAIT_SEC: '10' } });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  return new Promise((resolve) => {
    child.on('exit', () => {
      assert.ok(Number(out) < 800, `a stale marker must not hold the lane back, took ${out}ms`);
      resolve();
    });
  });
});

test('withTaskMoveLock: a move-lock key skips the discuss-priority backoff even with a fresh marker present', () => {
  const dir = makeInstancesDir();
  assert.equal(taskMoveLockKey('T-skip'), 'move.T-skip');
  fs.mkdirSync(path.join(dir, '.discuss-waiting'));
  fs.writeFileSync(path.join(dir, '.discuss-waiting', 'active-session'), ''); // fresh mtime
  // A short ceiling bounds the test: if backoff were NOT skipped, the child would wait ~1s+ here.
  const env = { ...process.env, DISCUSS_PRIORITY_MAX_WAIT_SEC: '1' };
  delete env.AGENT_MANAGER_PRIORITY_HOLDER;
  const child = require('child_process').spawn('node', ['-e', `
    const { withTaskMoveLock } = require(${JSON.stringify(require.resolve('./single-flight-lock.js'))});
    const start = Date.now();
    Promise.resolve(withTaskMoveLock(${JSON.stringify(dir)}, 'T-skip', () => {
      process.stdout.write(String(Date.now() - start));
    })).catch((e) => { process.stderr.write(String(e)); process.exitCode = 1; });
  `], { env });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  return new Promise((resolve) => {
    child.on('exit', (code) => {
      assert.equal(code, 0, `withTaskMoveLock child failed: ${err}`);
      assert.match(out, /^\d+$/, 'the child must report its elapsed time');
      const elapsedMs = Number(out);
      assert.ok(elapsedMs < 800, `a move-lock key must skip priority backoff against a fresh marker, took ${elapsedMs}ms`);
      resolve();
    });
  });
});

test('lockFilePath matches the exact bash lockfile name (interop depends on this)', () => {
  const dir = makeInstancesDir();
  assert.equal(lockFilePath(dir), path.join(dir, '.pipeline-single-flight.lock'));
});

test('lockFilePath with a key returns a distinct per-model lockfile', () => {
  const dir = makeInstancesDir();
  assert.equal(lockFilePath(dir, 'qwen2.5:3b'), path.join(dir, '.pipeline-single-flight.qwen2.5_3b.lock'));
  assert.notEqual(lockFilePath(dir, 'qwen2.5:3b'), lockFilePath(dir));
});

test('two different keys can be held concurrently -- the actual throughput fix', () => {
  const dir = makeInstancesDir();
  const fdA = acquire(dir, 'model-a');
  try {
    const result = spawnSync('bash', ['-c', `exec 200>"${lockFilePath(dir, 'model-b')}"; timeout 1 flock -n 200 && echo GOT_IT || echo BLOCKED`]);
    assert.match(result.stdout.toString(), /GOT_IT/, 'a lock held on model-a must not block a real flock attempt on model-b\'s own lockfile');
  } finally {
    release(fdA);
  }
});

test('the same key still serializes against itself, same as the old global lock did', () => {
  const dir = makeInstancesDir();
  const fdA = acquire(dir, 'model-a');
  try {
    const result = spawnSync('bash', ['-c', `exec 200>"${lockFilePath(dir, 'model-a')}"; timeout 1 flock -n 200 && echo GOT_IT || echo BLOCKED`]);
    assert.match(result.stdout.toString(), /BLOCKED/, 'a lock held on model-a must still block another attempt on the SAME key');
  } finally {
    release(fdA);
  }
});

test('withLock passes its key through to acquire', async () => {
  const dir = makeInstancesDir();
  await withLock(dir, async () => {
    const result = spawnSync('bash', ['-c', `exec 200>"${lockFilePath(dir, 'model-a')}"; timeout 1 flock -n 200 && echo GOT_IT || echo BLOCKED`]);
    assert.match(result.stdout.toString(), /BLOCKED/, 'withLock(dir, fn, "model-a") must actually lock model-a\'s own lockfile');
  }, 'model-a');
});

test('acquire then release: a second acquire() in the SAME process succeeds only after release()', () => {
  const dir = makeInstancesDir();
  const fd1 = acquire(dir);

  // A second acquire from a background child (bash flock, matching how a real other lane
  // would contend) must block until fd1 is released -- verified by timing, not just
  // "eventually returns".
  const start = Date.now();
  const child = require('child_process').spawn('bash', ['-c', `exec 200>"${lockFilePath(dir)}"; flock 200; echo ACQUIRED`]);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });

  setTimeout(() => release(fd1), 300);

  return new Promise((resolve) => {
    child.on('exit', () => {
      const elapsed = Date.now() - start;
      assert.ok(out.includes('ACQUIRED'));
      assert.ok(elapsed >= 250, `expected the waiter to block until release (~300ms), only waited ${elapsed}ms`);
      resolve();
    });
  });
});

test('a real bash flock process blocks on a Node-held lock and acquires the instant Node releases (cross-mechanism interop)', () => {
  const dir = makeInstancesDir();
  const fd = acquire(dir);

  const result = spawnSync('bash', ['-c', `exec 200>"${lockFilePath(dir)}"; timeout 1 flock -n 200 && echo GOT_IT || echo BLOCKED`]);
  assert.match(result.stdout.toString(), /BLOCKED/, 'a non-blocking flock attempt must fail while Node still holds the lock');

  release(fd);

  const result2 = spawnSync('bash', ['-c', `exec 200>"${lockFilePath(dir)}"; timeout 1 flock -n 200 && echo GOT_IT || echo BLOCKED`]);
  assert.match(result2.stdout.toString(), /GOT_IT/, 'a non-blocking flock attempt must succeed once Node has released');
});

test('withLock releases even when the wrapped function throws', async () => {
  const dir = makeInstancesDir();
  await assert.rejects(
    withLock(dir, () => { throw new Error('boom'); }),
    /boom/,
  );

  // Lock must be free afterward -- a real bash flock -n attempt should succeed immediately.
  const result = spawnSync('bash', ['-c', `exec 200>"${lockFilePath(dir)}"; timeout 1 flock -n 200 && echo FREE || echo STILL_HELD`]);
  assert.match(result.stdout.toString(), /FREE/, 'withLock must release the lock even after the wrapped function throws');
});

test('withLock releases after a successful async function and returns its value', async () => {
  const dir = makeInstancesDir();
  const value = await withLock(dir, async () => {
    await new Promise((r) => setTimeout(r, 10));
    return 'real-result';
  });
  assert.equal(value, 'real-result');

  const result = spawnSync('bash', ['-c', `exec 200>"${lockFilePath(dir)}"; timeout 1 flock -n 200 && echo FREE || echo STILL_HELD`]);
  assert.match(result.stdout.toString(), /FREE/);
});

test('release is safe to call twice (matches release_single_flight_lock()\'s own best-effort semantics)', () => {
  const dir = makeInstancesDir();
  const fd = acquire(dir);
  release(fd);
  assert.doesNotThrow(() => release(fd));
});

test('release(null) is a safe no-op', () => {
  assert.doesNotThrow(() => release(null));
  assert.doesNotThrow(() => release(undefined));
});

// acquire(): bounded wait ------------------------------------------------------------
// 2026-08-27, root-caused live: `lslocks` reported this exact lockfile held by a PID
// that no longer existed -- some prior holder died in a way that left the flock()
// unreleased, and every real waiter across all three daemons sat blocked for 20+
// minutes with zero recovery path. acquire() used to be a genuinely unbounded blocking
// call; this proves the new SINGLE_FLIGHT_LOCK_TIMEOUT_SECS-bounded wait actually times
// out (rather than hanging the test suite itself) and that the thrown message contains
// "timed out" -- the literal word local-worker.sh's/review-runner.sh's shared
// INFRA_FAILURE_PATTERN matches on, without which a lock timeout would have been
// miscategorized as a permanent content failure instead of a retryable infra one.
// 2026-08-31: the stuck holder must be a DIFFERENT process now -- a second acquire()
// from THIS process is reentrant (granted immediately, see the reentrancy tests below),
// which is the whole point of that fix. A real leaked/stuck lock only ever comes from
// another process's open file description.
test('acquire() times out (instead of hanging forever) when another process holds the lock, with a message matching INFRA_FAILURE_PATTERN', async () => {
  const dir = makeInstancesDir();
  // A background bash process grabs the lock and sits on it, never releasing within the test.
  const holder = require('child_process').spawn('bash', ['-c', `exec 200>"${lockFilePath(dir)}"; flock 200; sleep 30`]);
  await new Promise((r) => setTimeout(r, 200)); // let the holder actually acquire
  const prevTimeout = process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS;
  process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS = '1';
  try {
    assert.throws(() => acquire(dir), /timed out/);
  } finally {
    if (prevTimeout === undefined) delete process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS;
    else process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS = prevTimeout;
    holder.kill('SIGKILL');
  }
});

test('acquire() timing out does not leak the fd it opened for the failed attempt', async () => {
  const dir = makeInstancesDir();
  const holder = require('child_process').spawn('bash', ['-c', `exec 200>"${lockFilePath(dir)}"; flock 200; sleep 30`]);
  await new Promise((r) => setTimeout(r, 200));
  const prevTimeout = process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS;
  process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS = '1';
  try {
    assert.throws(() => acquire(dir));
  } finally {
    if (prevTimeout === undefined) delete process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS;
    else process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS = prevTimeout;
  }
  holder.kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 150)); // let the kernel drop the killed holder's lock

  // The lock must be immediately acquirable now -- if the failed attempt's fd leaked, a
  // stray open file description could keep the kernel lock table confused.
  const result = spawnSync('bash', ['-c', `exec 200>"${lockFilePath(dir)}"; timeout 1 flock -n 200 && echo FREE || echo STILL_HELD`]);
  assert.match(result.stdout.toString(), /FREE/);
});

// per-process reentrancy -----------------------------------------------------------
// 2026-08-31: the actual bug that made task bra-1788142124203 fail 19 times. A tier is
// wrapped in maybeLocked() -> withLock(dir, fn, MODEL) (whole-tier hold); inside fn,
// local-tool-client.js's runPlanWithTools() takes withLock(dir, ..., MODEL) again PER
// TURN. Same process, same key, different open file description -> the inner flock(2)
// blocked on the outer one for the full 600s timeout, every turn. A lock this process
// already holds is now re-granted immediately and released only when the outermost
// holder releases.
test('a second acquire() for the same key in the same process is granted immediately (reentrant), not blocked', () => {
  const dir = makeInstancesDir();
  const outer = acquire(dir, 'm');
  const start = Date.now();
  const inner = acquire(dir, 'm');
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 200, `reentrant acquire must be immediate, took ${elapsed}ms`);
  assert.equal(typeof inner, 'object'); // an opaque reentrant token, not a raw fd
  release(inner);
  release(outer);
});

test('reentrant depth: the lock stays held until the OUTERMOST holder releases', () => {
  const dir = makeInstancesDir();
  const stillHeld = () => spawnSync('bash', ['-c', `exec 200>"${lockFilePath(dir, 'm')}"; timeout 1 flock -n 200 && echo FREE || echo HELD`]).stdout.toString();

  const a = acquire(dir, 'm');
  const b = acquire(dir, 'm');
  const c = acquire(dir, 'm');
  assert.match(stillHeld(), /HELD/);
  release(c);
  assert.match(stillHeld(), /HELD/, 'still held after releasing the 3rd (innermost) acquire');
  release(b);
  assert.match(stillHeld(), /HELD/, 'still held after releasing the 2nd acquire');
  release(a);
  assert.match(stillHeld(), /FREE/, 'free only after the outermost release');
});

test('overlapping calls of one process: the lock is free once the last one ended, whichever ended first, and a second release changes nothing', () => {
  const sfl = require('./single-flight-lock.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfl-overlap-'));
  const free = () => spawnSync('flock', ['-n', sfl.lockFilePath(dir, 'm'), 'true']).status === 0;
  const first = sfl.acquire(dir, 'm');
  const second = sfl.acquire(dir, 'm');
  sfl.release(first);
  sfl.release(first);
  assert.equal(free(), false, 'the second call still runs');
  assert.equal(sfl.heldHere(dir, 'm'), true);
  const third = sfl.acquire(dir, 'm');
  sfl.release(second);
  sfl.release(second);
  assert.equal(free(), false, 'the third call still runs');
  sfl.release(third);
  assert.equal(free(), true);
  assert.equal(sfl.heldHere(dir, 'm'), false);
});

test('reentrancy is per-key: two different keys in the same process each take a real lock', () => {
  const dir = makeInstancesDir();
  const m1 = acquire(dir, 'm1');
  const m2 = acquire(dir, 'm2'); // NOT reentrant -- different lockfile
  assert.equal(typeof m2, 'number', 'a different key must be a real fd, not a reentrant token');
  const heldA = spawnSync('bash', ['-c', `exec 200>"${lockFilePath(dir, 'm1')}"; timeout 1 flock -n 200 && echo FREE || echo HELD`]).stdout.toString();
  const heldB = spawnSync('bash', ['-c', `exec 200>"${lockFilePath(dir, 'm2')}"; timeout 1 flock -n 200 && echo FREE || echo HELD`]).stdout.toString();
  assert.match(heldA, /HELD/);
  assert.match(heldB, /HELD/);
  release(m2);
  release(m1);
});

test('withLock nested on the same key completes without self-deadlock (the bra-1788142124203 scenario)', async () => {
  const dir = makeInstancesDir();
  const start = Date.now();
  const value = await withLock(dir, async () => {
    return withLock(dir, async () => {
      const held2 = spawnSync('bash', ['-c', `exec 200>"${lockFilePath(dir, 'm')}"; timeout 1 flock -n 200 && echo FREE || echo HELD`]).stdout.toString();
      assert.match(held2, /HELD/, 'the lock is genuinely held while inside the nested withLock');
      return 'nested-ok';
    }, 'm');
  }, 'm');
  const elapsed = Date.now() - start;
  assert.equal(value, 'nested-ok');
  assert.ok(elapsed < 2000, `nested withLock must not stall on the lock, took ${elapsed}ms`);

  const freed = spawnSync('bash', ['-c', `exec 200>"${lockFilePath(dir, 'm')}"; timeout 1 flock -n 200 && echo FREE || echo HELD`]).stdout.toString();
  assert.match(freed, /FREE/, 'both nested holds released after the outer withLock returns');
});

// FIFO ticket queue --------------------------------------------------------------
// 2026-08-31: flock(2) has no ordering guarantee, so under sustained contention a third
// consumer starves (in the incident, worker-reasoning lost the acquire race to worker-1
// + the reviewer for 600s straight, every attempt). Waiters now queue by timestamped
// ticket and only attempt the real flock once at the head of the line.
test('FIFO: staggered waiters acquire in enqueue order', async () => {
  const dir = makeInstancesDir();
  const outFile = path.join(dir, 'order.log');
  fs.writeFileSync(outFile, '');
  const sflPath = require.resolve('./single-flight-lock.js');
  const qdir = queueDirPath(dir, 'k');

  const gate = acquire(dir, 'k'); // hold it so both waiters must queue

  const mkWaiter = (label) => require('child_process').spawn('node', ['-e', `
    const { acquire, release } = require(${JSON.stringify(sflPath)});
    const fs = require('fs');
    const fd = acquire(${JSON.stringify(dir)}, 'k');
    fs.appendFileSync(${JSON.stringify(outFile)}, ${JSON.stringify(label)} + String.fromCharCode(10));
    setTimeout(() => release(fd), 60);
  `], { stdio: ['ignore', 'ignore', 'inherit'] });
  // A fixed 150 ms stagger between the two spawns was a race: under load node can start the later child
  // first. Each child is started only after the previous one's ticket is on disk, so the enqueue order is known.
  const queued = () => (fs.existsSync(qdir) ? fs.readdirSync(qdir).filter((n) => /^\d{20}\./.test(n)).length : 0);
  const until = async (n) => { while (queued() < n) await new Promise((r) => setTimeout(r, 20)); };

  const a = mkWaiter('A');
  await until(1);
  const b = mkWaiter('B');
  await until(2);

  release(gate); // both are queued

  await Promise.all([a, b].map((c) => new Promise((r) => c.on('exit', r))));
  assert.equal(fs.readFileSync(outFile, 'utf8').trim(), 'A\nB', 'the earlier-enqueued waiter (A) must be granted first');
});

test('FIFO: a ticket owned by a dead pid is swept and does not wedge the queue', () => {
  const dir = makeInstancesDir();
  const qdir = queueDirPath(dir, 'k');
  fs.mkdirSync(qdir, { recursive: true });
  // Oldest-possible ticket, owned by a pid that cannot exist.
  fs.writeFileSync(path.join(qdir, '00000000000000000001.999999.deadbeef'), '');

  const start = Date.now();
  const fd = acquire(dir, 'k');
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 2000, `a dead-pid ticket must not block a live acquire, took ${elapsed}ms`);
  assert.deepEqual(fs.readdirSync(qdir).filter((n) => /^\d{20}\./.test(n)), [], 'the stale ticket was swept and our own ticket cleaned up');
  release(fd);
});

// ---------------------------------------------------------------------------
// Cross-language FIFO: scripts/agent-manager-common.sh's acquire_single_flight_lock
// (the reviewer lane) must enqueue in the SAME per-model queue dir with a
// byte-compatible ticket name, so the reviewer takes its fair turn instead of
// cutting the worker line. This is the "huge blocker for the entire life of the
// project" fix -- the reviewer's raw flock(2) used to starve a worker lane for
// the full 600s timeout, every attempt (task bra-1788142124203).
// ---------------------------------------------------------------------------
const REPO_ROOT = path.join(__dirname, '..');
const COMMON_SH = path.join(REPO_ROOT, 'scripts', 'agent-manager-common.sh');

test('bash acquire_single_flight_lock enqueues in the JS queue dir and is granted once JS releases', () => {
  const dir = makeInstancesDir();
  const fd = acquire(dir, 'k'); // JS holds it -- bash must queue behind us

  const script = `
    set -u
    INSTANCES_DIR=${JSON.stringify(dir)}
    SINGLE_FLIGHT_LOCK_TIMEOUT_SECS=10
    source ${JSON.stringify(COMMON_SH)}
    acquire_single_flight_lock k && { echo BASH_GOT_IT; release_single_flight_lock; }
  `;
  const child = require('child_process').spawn('bash', ['-c', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });

  const start = Date.now();
  setTimeout(() => release(fd), 400);

  return new Promise((resolve) => {
    child.on('exit', (code) => {
      const elapsed = Date.now() - start;
      assert.equal(code, 0, 'bash acquire_single_flight_lock must succeed once JS releases');
      assert.match(out, /BASH_GOT_IT/);
      assert.ok(elapsed >= 300, `bash must have waited in the queue for the JS holder (~400ms), only waited ${elapsed}ms`);
      // Its ticket must be cleaned up -- no wedged queue.
      assert.deepEqual(
        fs.readdirSync(queueDirPath(dir, 'k')).filter((n) => /^\d{20}\./.test(n)),
        [],
        'bash must remove its ticket from the shared queue dir on the way out',
      );
      resolve();
    });
  });
});

test('cross-language FIFO order: a bash waiter enqueued before a JS waiter is granted first', () => {
  const dir = makeInstancesDir();
  const outFile = path.join(dir, 'order.log');
  fs.writeFileSync(outFile, '');
  const sflPath = require.resolve('./single-flight-lock.js');

  const gate = acquire(dir, 'k'); // both waiters must queue behind this

  // bash waiter enqueues immediately.
  const bashScript = `
    set -u
    INSTANCES_DIR=${JSON.stringify(dir)}
    SINGLE_FLIGHT_LOCK_TIMEOUT_SECS=15
    source ${JSON.stringify(COMMON_SH)}
    acquire_single_flight_lock k && { printf BASH >> ${JSON.stringify(outFile)}; sleep 0.1; release_single_flight_lock; }
  `;
  const bashWaiter = require('child_process').spawn('bash', ['-c', bashScript], { stdio: ['ignore', 'ignore', 'inherit'] });

  // JS waiter enqueues clearly later.
  const jsWaiter = () => require('child_process').spawn('node', ['-e', `
    const { acquire, release } = require(${JSON.stringify(sflPath)});
    const fs = require('fs');
    const fd = acquire(${JSON.stringify(dir)}, 'k');
    fs.appendFileSync(${JSON.stringify(outFile)}, 'JS');
    setTimeout(() => release(fd), 60);
  `], { stdio: ['ignore', 'ignore', 'inherit'] });

  return new Promise((resolve) => {
    setTimeout(() => {
      const js = jsWaiter();
      setTimeout(() => release(gate), 250); // release once both are queued
      Promise.all([bashWaiter, js].map((c) => new Promise((r) => c.on('exit', r)))).then(() => {
        assert.equal(
          fs.readFileSync(outFile, 'utf8').trim(),
          'BASHJS',
          'the earlier-enqueued bash waiter must be granted before the later JS waiter',
        );
        resolve();
      });
    }, 300);
  });
});

// Task-move lock (2026-09-27) -- the concurrency test the original incident needed. A
// mocked single-process test proves nothing about the real failure mode (two SEPARATE
// processes racing to move the same task id): this spawns two real child processes that
// both call withTaskMoveLock for the SAME task id at nearly the same instant, each
// holding it across a real sleep, and asserts their critical sections never overlap in
// wall-clock time -- not just that the output bytes happen to look clean.
function childMoveLockScript(dir, taskId, logPath) {
  return `
    const { withTaskMoveLock } = require(${JSON.stringify(require.resolve('./single-flight-lock.js'))});
    const fs = require('fs');
    withTaskMoveLock(${JSON.stringify(dir)}, ${JSON.stringify(taskId)}, () => {
      fs.appendFileSync(${JSON.stringify(logPath)}, \`\${process.pid} START \${Date.now()}\\n\`);
      execFileSyncSleep();
      fs.appendFileSync(${JSON.stringify(logPath)}, \`\${process.pid} END \${Date.now()}\\n\`);
    }).then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
    function execFileSyncSleep() {
      require('child_process').execFileSync('sleep', ['0.4']);
    }
  `;
}

test('withTaskMoveLock: two real concurrent processes racing the SAME task id never overlap in wall-clock time', () => {
  const dir = makeInstancesDir();
  const logPath = path.join(dir, 'move-log.txt');
  const taskId = 'adhoc-concurrency-test-task-id';

  const c1 = require('child_process').spawn('node', ['-e', childMoveLockScript(dir, taskId, logPath)]);
  const c2 = require('child_process').spawn('node', ['-e', childMoveLockScript(dir, taskId, logPath)]);

  return new Promise((resolve, reject) => {
    let exited = 0;
    const onExit = (code) => {
      exited += 1;
      if (code !== 0) return reject(new Error(`child exited ${code}`));
      if (exited < 2) return;
      const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => {
        const [pid, kind, ts] = l.split(' ');
        return { pid, kind, ts: Number(ts) };
      });
      assert.equal(lines.length, 4, `expected 4 log lines (2 per process), got ${lines.length}: ${JSON.stringify(lines)}`);
      const byPid = new Map();
      for (const l of lines) {
        if (!byPid.has(l.pid)) byPid.set(l.pid, {});
        byPid.get(l.pid)[l.kind] = l.ts;
      }
      const spans = [...byPid.values()];
      assert.equal(spans.length, 2, 'expected exactly 2 distinct pids');
      const [a, b] = spans;
      // Mutual exclusion, checked in wall-clock time, not byte order: one span's END must
      // be <= the other's START. If both held the lock "at once" this would fail (a.START
      // < b.END AND b.START < a.END -- a genuine time overlap), which is exactly the shape
      // the original incident had no test to catch.
      const noOverlap = (a.END <= b.START) || (b.END <= a.START);
      assert.ok(noOverlap, `expected serialized (non-overlapping) critical sections, got ${JSON.stringify({ a, b })}`);
      resolve();
    };
    c1.on('exit', onExit);
    c2.on('exit', onExit);
  });
});

// Same test, run WITHOUT the lock (raw sleep+append, no acquire/release at all) --
// confirms this test methodology is real: two truly unsynchronized processes DO overlap
// in wall-clock time, so the assertion above is actually exercising the lock, not just
// passing regardless of whether it does anything.
test('sanity check: the SAME two-process race, with no lock at all, DOES overlap (proves the test above is real)', () => {
  const dir = makeInstancesDir();
  const logPath = path.join(dir, 'move-log-unlocked.txt');
  const unlockedScript = `
    const fs = require('fs');
    fs.appendFileSync(${JSON.stringify(logPath)}, \`\${process.pid} START \${Date.now()}\\n\`);
    require('child_process').execFileSync('sleep', ['0.4']);
    fs.appendFileSync(${JSON.stringify(logPath)}, \`\${process.pid} END \${Date.now()}\\n\`);
  `;
  const c1 = require('child_process').spawn('node', ['-e', unlockedScript]);
  const c2 = require('child_process').spawn('node', ['-e', unlockedScript]);

  return new Promise((resolve, reject) => {
    let exited = 0;
    const onExit = (code) => {
      exited += 1;
      if (code !== 0) return reject(new Error(`child exited ${code}`));
      if (exited < 2) return;
      const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => {
        const [pid, kind, ts] = l.split(' ');
        return { pid, kind, ts: Number(ts) };
      });
      const byPid = new Map();
      for (const l of lines) {
        if (!byPid.has(l.pid)) byPid.set(l.pid, {});
        byPid.get(l.pid)[l.kind] = l.ts;
      }
      const [a, b] = [...byPid.values()];
      const overlapped = (a.START < b.END) && (b.START < a.END);
      assert.ok(overlapped, `expected the UNLOCKED race to overlap (both started before either finished) -- if this fails the test methodology itself is unreliable, got ${JSON.stringify({ a, b })}`);
      resolve();
    };
    c1.on('exit', onExit);
    c2.on('exit', onExit);
  });
});

// Cross-language parity for the task-move lock (2026-09-27): apply-task.sh's
// acquire_single_flight_lock (agent-manager-common.sh) and single-flight-lock.js's
// taskMoveLockKey MUST resolve to the byte-for-byte identical lockfile path for the same
// task id, or the two sides serialize against two DIFFERENT lockfiles and provide no
// mutual exclusion at all -- silently. Computes the JS side via the real lockFilePath/
// taskMoveLockKey functions and the bash side via the real sed sanitization
// agent-manager-common.sh's acquire_single_flight_lock actually uses (copied verbatim
// from that function's own body, not hand-approximated), and asserts they match. This
// was verified by hand once during implementation and NOT committed as a real test --
// caught by review, which correctly rejected an earlier draft for claiming this
// verification existed when it didn't.
test('taskMoveLockKey resolves to the SAME lockfile path bash\'s acquire_single_flight_lock would compute for the same task id', () => {
  const dir = makeInstancesDir();
  const taskId = 'adhoc-some-real-shaped-task-id-1234567890';

  const jsPath = lockFilePath(dir, taskMoveLockKey(taskId));

  const bashResult = spawnSync('bash', ['-c', `
    INSTANCES_DIR=${JSON.stringify(dir)}
    key="move.${taskId}"
    safe_key="$(printf '%s' "$key" | sed -E 's/[^A-Za-z0-9._-]+/_/g')"
    echo "\${INSTANCES_DIR}/.pipeline-single-flight.\${safe_key}.lock"
  `]);
  const bashPath = bashResult.stdout.toString().trim();

  assert.equal(bashPath, jsPath, 'JS and bash must compute the identical lockfile path for the same task id, or the two sides never actually serialize against each other');
});

// ---- class order in the flock queue (the arbiter passes its lease class rank) ----------------------------------------------------

test('queueHead: lowest rank first, oldest first within a rank, unranked tickets count as rank 2', () => {
  const dir = makeInstancesDir();
  const q = path.join(dir, 'q');
  fs.mkdirSync(q);
  const put = (ms, rank) => fs.writeFileSync(path.join(q, `${String(ms).padStart(20, '0')}.1.aa${ms}`), rank === undefined ? '' : String(rank));
  put(100, 4);          // a 'direct' call that arrived first
  put(200, 1);          // a 'review' call that arrived later
  put(300, 1);          // a later review call
  assert.equal(queueHead(q), `${'200'.padStart(20, '0')}.1.aa200`);
  fs.unlinkSync(path.join(q, `${'200'.padStart(20, '0')}.1.aa200`));
  assert.equal(queueHead(q), `${'300'.padStart(20, '0')}.1.aa300`);
  fs.unlinkSync(path.join(q, `${'300'.padStart(20, '0')}.1.aa300`));
  assert.equal(queueHead(q), `${'100'.padStart(20, '0')}.1.aa100`);
  put(50, undefined);   // unranked, older than the rank-4 ticket: rank 2 beats rank 4
  assert.equal(queueHead(q), `${'50'.padStart(20, '0')}.1.aa50`);
  put(10, -1);          // a critical rank goes first of all
  assert.equal(queueHead(q), `${'10'.padStart(20, '0')}.1.aa10`);
});

test('acquire({rank}): a lower-rank waiter that arrives later takes the lock before an earlier higher-rank waiter', () => {
  const dir = makeInstancesDir();
  const here = path.join(__dirname, 'single-flight-lock.js');
  const log = path.join(dir, 'order.log');
  const child = (name, rank, delayMs) => `
    const sfl = require(${JSON.stringify(here)});
    setTimeout(() => {}, 0);
    const end = Date.now() + ${delayMs}; while (Date.now() < end) {}
    const h = sfl.acquire(${JSON.stringify(dir)}, undefined, { skipPriorityBackoff: true, rank: ${rank} });
    require('fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name)} + '\\n');
    sfl.release(h);`;
  const holder = acquire(dir, undefined, { skipPriorityBackoff: true });   // this process holds the lock while the two children queue
  const { spawn } = require('child_process');
  const low = spawn(process.execPath, ['-e', child('direct', 4, 0)], { stdio: 'ignore' });
  const high = spawn(process.execPath, ['-e', child('review', 1, 1500)], { stdio: 'ignore' });
  let done = 0;
  return new Promise((resolve) => {
    const finish = () => { if (++done === 2) resolve(); };
    low.on('exit', finish); high.on('exit', finish);
    setTimeout(() => release(holder), 3500);                              // both are queued by now: direct first, review later
  }).then(() => {
    assert.equal(fs.readFileSync(log, 'utf8'), 'review\ndirect\n');
  });
});
