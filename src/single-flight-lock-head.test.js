'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Shell head-of-line rule: scripts/agent-manager-common.sh am_single_flight_head + acquire_single_flight_lock
// must agree with queueHead() in src/single-flight-lock.js (the reference rule). Every case runs against a
// temp instances folder, never the real one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { queueHead } = require('./single-flight-lock.js');

const COMMON = path.resolve(__dirname, '..', 'scripts', 'agent-manager-common.sh');
const NOW = Date.now();

function withTempInstances(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-head-test-'));
  const ctx = {
    instances: path.join(root, 'instances'),
    env: {
      PACKAGE_SRC_DIR: path.join(root, 'package-src'),
      PIPELINE_DIR: path.join(root, 'pipeline'),
      TEMP_DIR: path.join(root, 'temp'),
      INSTANCES_DIR: path.join(root, 'instances'),
    },
  };
  try {
    for (const d of [ctx.env.PACKAGE_SRC_DIR, ctx.env.PIPELINE_DIR, ctx.env.TEMP_DIR, ctx.env.INSTANCES_DIR]) {
      fs.mkdirSync(d, { recursive: true });
    }
    return fn(ctx);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function shellEnv(ctx, extra = {}) {
  const env = { ...process.env, ...ctx.env, ...extra };
  delete env.AGENT_MANAGER_PRIORITY_HOLDER;
  return env;
}

function queueDir(ctx) {
  return path.join(ctx.instances, '.pipeline-single-flight-queue');
}

function ticketName(ms, pid, tag) {
  return `${String(ms).padStart(20, '0')}.${pid}.${tag}`;
}

function writeTicket(dir, name, text) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
}

// Runs the real shell acquire (default key) in a bash child; prints ACQUIRED on success.
function shellAcquire(ctx, timeoutSecs) {
  return spawnSync('bash', ['-c',
    `source ${JSON.stringify(COMMON)}; acquire_single_flight_lock '' '' && echo ACQUIRED`], {
    env: shellEnv(ctx, { SINGLE_FLIGHT_LOCK_TIMEOUT_SECS: String(timeoutSecs) }),
    encoding: 'utf8',
    timeout: 60000,
  });
}

// Prints the shell's am_single_flight_head for one queue dir.
function shellHead(ctx, qdir) {
  const r = spawnSync('bash', ['-c',
    `source ${JSON.stringify(COMMON)}; am_single_flight_head "$1"`, 'bash', qdir], {
    env: shellEnv(ctx),
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(r.status, 0, `am_single_flight_head failed: ${r.stderr}`);
  return r.stdout.replace(/\n$/, '');
}

test('an older live rank-3 ticket does not block a shell waiter (the head is the lowest rank)', () => {
  withTempInstances((ctx) => {
    writeTicket(queueDir(ctx), ticketName(NOW - 60_000, process.pid, 'aaaa0003'), '3');
    const t0 = Date.now();
    const r = shellAcquire(ctx, 8);
    const elapsedMs = Date.now() - t0;
    assert.equal(r.status, 0, `shell waiter failed after ${elapsedMs}ms: ${r.stderr}`);
    assert.match(r.stdout, /ACQUIRED/);
    assert.ok(elapsedMs < 5000, `a rank-3 ticket must not block a rank-2 waiter, took ${elapsedMs}ms`);
  });
});

test('an older live rank-2 or rank-1 ticket is waited for by a shell waiter', () => {
  for (const rankText of ['2', '1']) {
    withTempInstances((ctx) => {
      writeTicket(queueDir(ctx), ticketName(NOW - 60_000, process.pid, 'bbbb0001'), rankText);
      const r = shellAcquire(ctx, 2);
      assert.notEqual(r.status, 0, `rank ${rankText} ticket must block the waiter until its timeout`);
      assert.doesNotMatch(r.stdout, /ACQUIRED/);
      assert.match(r.stderr, /never reached the head/, `rank ${rankText}: ${r.stderr}`);
    });
  }
});

test('am_single_flight_head matches queueHead() for a mixed ticket set', () => {
  withTempInstances((ctx) => {
    const q = queueDir(ctx);
    const pid = 4242424; // neither function checks liveness
    const names = {
      empty: ticketName(NOW - 9000, pid, 'c0000001'),
      rank2: ticketName(NOW - 8000, pid, 'c0000002'),
      rank1a: ticketName(NOW - 7000, pid, 'c0000003'),
      rank3: ticketName(NOW - 6000, pid, 'c0000004'),
      junk: ticketName(NOW - 5000, pid, 'c0000005'),
      rank1b: ticketName(NOW - 4000, pid, 'c0000006'),
    };
    writeTicket(q, names.empty, '');
    writeTicket(q, names.rank2, ' 2\n');
    writeTicket(q, names.rank1a, '1');
    writeTicket(q, names.rank3, '3');
    writeTicket(q, names.junk, 'x');
    writeTicket(q, names.rank1b, '1');
    fs.writeFileSync(path.join(q, 'not-a-ticket'), '0');
    fs.writeFileSync(path.join(q, '1234.5.zz'), '0'); // short prefix: not a ticket

    const shell1 = shellHead(ctx, q);
    assert.equal(shell1, queueHead(q), 'shell and JS must pick the same head');
    assert.equal(shell1, names.rank1a, 'oldest rank-1 ticket is the head');

    // Remove both rank-1 tickets: now the oldest rank-2 (empty) ticket is the head.
    fs.unlinkSync(path.join(q, names.rank1a));
    fs.unlinkSync(path.join(q, names.rank1b));
    const shell2 = shellHead(ctx, q);
    assert.equal(shell2, queueHead(q), 'shell and JS must agree once rank 1 is gone');
    assert.equal(shell2, names.empty, 'oldest unranked (empty) ticket is the head');
  });
});

test('a ticket whose pid is gone is swept and never chosen', () => {
  withTempInstances((ctx) => {
    const q = queueDir(ctx);
    const deadPid = spawnSync('true').pid; // a child that has already exited
    const deadName = ticketName(NOW - 60_000, deadPid, 'dddd0001');
    writeTicket(q, deadName, '1');
    const r = shellAcquire(ctx, 8);
    assert.equal(r.status, 0, `waiter must not be blocked by a dead ticket: ${r.stderr}`);
    assert.match(r.stdout, /ACQUIRED/);
    assert.equal(fs.existsSync(path.join(q, deadName)), false, 'the dead-pid ticket must be swept');
  });
});
