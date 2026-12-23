'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { runGitWithStall, STALL_MESSAGE_PREFIX } = require('../src/git-stall-deadline.js');

const startedAt = Date.now();
after(() => {
  console.log(`git-runner-stall tests: ${Date.now() - startedAt} ms total`);
});

// TEST DOUBLES. Nothing in this file starts a process or sends a signal.
// makeFake returns a fake spawn that yields an EventEmitter replaying a scripted plan with one-shot
// timers, and a fake kill that only records (pid, signal). FAKE_PID is not a real pid.
const FAKE_PID = 424242;

function makeFake(plan = {}) {
  const { chunks = [], closeAfterMs = null, code = 0 } = plan;
  const fake = { spawnCount: 0, kills: [] };
  let child = null;
  let timers = [];
  const later = (fn, ms) => { timers.push(setTimeout(fn, ms)); };
  const stopTimers = () => {
    for (const t of timers) clearTimeout(t);
    timers = [];
  };

  // Test double for child_process.spawn.
  fake.spawn = () => {
    fake.spawnCount += 1;
    child = new EventEmitter();
    child.pid = FAKE_PID;
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    for (const [at, text] of chunks) later(() => child.stdout.emit('data', text), at);
    if (closeAfterMs !== null) {
      later(() => {
        child.emit('exit', code, null);
        child.emit('close', code, null);
      }, closeAfterMs);
    }
    return child;
  };

  // Test double for the signal: records the call. SIGTERM stops the fake child's timers and
  // reports the exit asynchronously, as a real child would.
  fake.kill = (pid, signal) => {
    fake.kills.push({ pid, signal });
    if (signal === 'SIGTERM') {
      stopTimers();
      setImmediate(() => {
        child.emit('exit', null, signal);
        child.emit('close', null, signal);
      });
    }
  };
  return fake;
}

function runFake(plan, opts) {
  const fake = makeFake(plan);
  const promise = runGitWithStall(['status'], { ...opts, spawn: fake.spawn, kill: fake.kill });
  return { fake, promise };
}

describe('runGitWithStall (fakes only)', () => {
  it('progress case: steady output for longer than stallMs completes unstalled', async () => {
    const chunks = Array.from({ length: 10 }, (_, i) => [10 * (i + 1), `progress ${i}\n`]);
    chunks.push([110, 'finished\n']);
    const { fake, promise } = runFake({ chunks, closeAfterMs: 130, code: 0 }, { stallMs: 100 });
    const result = await promise;
    assert.equal(result.stalled, false);
    assert.equal(result.killedBy, null);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /progress 9/);
    assert.match(result.stdout, /finished/);
    assert.equal(fake.spawnCount, 1);
    assert.deepEqual(fake.kills, []);
  });

  it('silent case: no output past stallMs is reported as stalled and the child is signalled', async () => {
    const { fake, promise } = runFake({ chunks: [], closeAfterMs: null }, { stallMs: 50 });
    const result = await promise;
    assert.equal(result.stalled, true);
    assert.equal(result.killedBy, 'stall');
    assert.ok(result.message.startsWith(STALL_MESSAGE_PREFIX), result.message);
    assert.deepEqual(fake.kills, [{ pid: FAKE_PID, signal: 'SIGTERM' }]);
  });

  it('silent wall-clock case: output that keeps coming is killed at silentWallMs', async () => {
    const chunks = Array.from({ length: 30 }, (_, i) => [10 * (i + 1), `tick ${i}\n`]);
    const { fake, promise } = runFake(
      { chunks, closeAfterMs: 400, code: 0 },
      { stallMs: 1000, silent: true, silentWallMs: 100 },
    );
    const result = await promise;
    assert.equal(result.killedBy, 'wall');
    assert.equal(result.stalled, false);
    assert.equal(result.code, null);
    assert.deepEqual(fake.kills, [{ pid: FAKE_PID, signal: 'SIGTERM' }]);
  });

  it('rejects non-positive or non-finite limits with TypeError and never spawns', async () => {
    const bad = [
      { stallMs: 0 },
      { stallMs: -1 },
      { stallMs: NaN },
      { stallMs: Infinity },
      { stallMs: undefined },
      ...[0, -1, NaN, Infinity, undefined].map((silentWallMs) => ({ stallMs: 300, silent: true, silentWallMs })),
    ];
    for (const opts of bad) {
      const { fake, promise } = runFake({ chunks: [[5, 'x\n']], closeAfterMs: 10, code: 0 }, opts);
      await assert.rejects(promise, TypeError, `accepted ${JSON.stringify(opts)}`);
      assert.equal(fake.spawnCount, 0, `spawned for ${JSON.stringify(opts)}`);
      assert.deepEqual(fake.kills, []);
    }
  });
});
