'use strict';

// The stuck-only supervisor of a drafting run_bash command and what runBashTool does with it. No test signals a process of its own choosing: the fake-child tests
// inject kill, and the real commands are ended only by the supervisor's own child handle or runBashTool's chat limit.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { supervise, readProgress, STUCK } = require('./command-supervise.js');
const { buildWriteToolHandlers, buildChatToolHandlers } = require('./local-tool-client.js');
const { draftCommandStallMs, CHAT_BASH_TIMEOUT_MS } = require('./local-tool-fs-tools.js');

function fake(readings) {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kills = [];
  child.kill = (sig) => child.kills.push(sig);
  const pending = [];
  let out = '';
  let err = '';
  const done = supervise({
    command: 'x', args: [], windowMs: 1000,
    out: { write: (d) => { out += d; } }, err: { write: (d) => { err += d; } },
    spawn: () => child,
    read: () => (readings.length > 1 ? readings.shift() : readings[0]),
    timers: { set: (fn) => { pending.push(fn); return fn; }, clear: () => {} },
  });
  return { child, done, tick: () => pending.shift()(), out: () => out, err: () => err };
}

test('supervise: a command with no output and no I/O across one window is ended as stuck', async () => {
  const f = fake([{ pids: [7], wrote: 100 }]);
  f.tick();
  assert.deepEqual(f.child.kills, []);
  f.tick();
  assert.deepEqual(f.child.kills, ['SIGKILL']);
  f.child.emit('close', null);
  assert.equal(await f.done, 124);
  assert.match(f.err(), /ended as stuck/);
});

test('supervise: output or I/O each keep a command going', async () => {
  const moving = fake([{ pids: [1], wrote: 0 }, { pids: [1, 2], wrote: 0 }, { pids: [1, 2, 3], wrote: 0 }, { pids: [1], wrote: 0 }]);
  for (let i = 0; i < 4; i += 1) moving.tick();
  assert.deepEqual(moving.child.kills, []);
  moving.child.emit('close', 0);
  assert.equal(await moving.done, 0);
  const f = fake([{ pids: [7], wrote: 100 }]);
  for (let i = 0; i < 4; i += 1) { f.child.stdout.emit('data', 'a'); f.tick(); }
  assert.deepEqual(f.child.kills, []);
  f.child.emit('close', 3);
  assert.equal(await f.done, 3);
  assert.equal(f.out(), 'aaaa');
  assert.equal(f.err(), '');
});

test('supervise: a tree whose only change per window is the same small timer read and write is ended as stuck', async () => {
  const f = fake([{ pids: [1, 2], wrote: 16 }, { pids: [1, 2], wrote: 32 }, { pids: [1, 2], wrote: 48 }]);
  f.tick();
  f.tick();
  assert.deepEqual(f.child.kills, ['SIGKILL']);
  f.child.emit('close', null);
  assert.equal(await f.done, 124);
});

test('supervise: a tree where only a timer moves a few bytes, with a silent pipe reader beside it, is ended as stuck', async () => {
  const f = fake([{ pids: [1, 2, 3], wrote: 16, piped: 40 }, { pids: [1, 2, 3], wrote: 32, piped: 40 }, { pids: [1, 2, 3], wrote: 48, piped: 40 }]);
  f.tick();
  f.tick();
  assert.deepEqual(f.child.kills, ['SIGKILL']);
  f.child.emit('close', null);
  assert.equal(await f.done, 124);
});

test('supervise: a pipe reader that read a few bytes since the last window does not end the run', async () => {
  const f = fake([{ pids: [1, 2], wrote: 0, piped: 0 }, { pids: [1, 2], wrote: 0, piped: 7 }, { pids: [1, 2], wrote: 0, piped: 14 }]);
  for (let i = 0; i < 3; i += 1) f.tick();
  assert.deepEqual(f.child.kills, []);
  f.child.emit('close', 0);
  assert.notEqual(await f.done, 124);
});

test('supervise: a window with a new pid does not end the run', async () => {
  const f = fake([{ pids: [1], wrote: 0 }, { pids: [1, 2], wrote: 0 }, { pids: [1, 3], wrote: 0 }]);
  for (let i = 0; i < 3; i += 1) f.tick();
  assert.deepEqual(f.child.kills, []);
  f.child.emit('close', 0);
  assert.notEqual(await f.done, 124);
});

test('supervise: a window with an 8192-byte write does not end the run', async () => {
  const f = fake([{ pids: [1], wrote: 0 }, { pids: [1], wrote: 8192 }, { pids: [1], wrote: 16384 }]);
  for (let i = 0; i < 3; i += 1) f.tick();
  assert.deepEqual(f.child.kills, []);
  f.child.emit('close', 0);
  assert.notEqual(await f.done, 124);
});

test('supervise: a window with printed output does not end the run', async () => {
  const f = fake([{ pids: [1], wrote: 5 }]);
  for (let i = 0; i < 3; i += 1) { f.child.stdout.emit('data', 'x'); f.tick(); }
  assert.deepEqual(f.child.kills, []);
  f.child.emit('close', 0);
  assert.notEqual(await f.done, 124);
});

test('supervise: new process ids that run nothing new (a loop that only sleeps) are ended as stuck', async () => {
  const f = fake([1, 2, 3].map((n) => ({ pids: [10, 10 + n], cmds: ['bash loop', 'sleep 30'], wrote: 0 })));
  f.tick();
  f.tick();
  assert.deepEqual(f.child.kills, ['SIGKILL']);
  f.child.emit('close', null);
  assert.equal(await f.done, 124);
});

test('supervise: a command line the run has not had before keeps it going', async () => {
  const f = fake(['a', 'b', 'c'].map((n, i) => ({ pids: [10, 11 + i], cmds: ['make', `cc ${n}.c`], wrote: 0 })));
  for (let i = 0; i < 3; i += 1) f.tick();
  assert.deepEqual(f.child.kills, []);
  f.child.emit('close', 0);
  assert.notEqual(await f.done, 124);
});

test('a real loop that only sleeps is ended as stuck', () => {
  withRepo(1000, ({ draft }) => {
    // It ends by itself after 30 s, so a broken supervisor cannot leave it running.
    const r = draft('while [ $SECONDS -lt 30 ]; do sleep 0.7; done; echo done');
    assert.equal(r.stoppedBecause, STUCK, JSON.stringify(r));
    assert.equal(r.exitCode, 124);
  });
});

test('readProgress: reads a process and its children, and refuses pid 1 and unreadable pids', () => {
  const io = 'rchar: 1\nwchar: 2\nsyscr: 9\nread_bytes: 3\nwrite_bytes: 4\n';
  // The stat files move with processor time; they are not read, so they cannot count as progress.
  const files = { '/proc/7/stat': '7 (a) R 999', '/proc/7/io': io, '/proc/7/task/7/children': '8 ', '/proc/8/io': io };
  const fsImpl = { readFileSync: (p) => { if (p in files) return files[p]; throw new Error('gone'); }, readdirSync: (p) => (p === '/proc/7/task' ? ['7'] : []) };
  assert.equal(readProgress(7, fsImpl), '10+10');
  assert.equal(readProgress(1, fsImpl), null);
  assert.equal(readProgress(99, fsImpl), null);
});

test('the window setting: unset or unusable is the old 30 s, a number is used', () => {
  assert.equal(draftCommandStallMs({}), 30000);
  assert.equal(draftCommandStallMs({}), CHAT_BASH_TIMEOUT_MS);
  assert.equal(draftCommandStallMs({ AGENT_MANAGER_DRAFT_COMMAND_STALL_MS: '0' }), 30000);
  assert.equal(draftCommandStallMs({ AGENT_MANAGER_DRAFT_COMMAND_STALL_MS: '600000' }), 600000);
});

function withRepo(windowMs, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-only-'));
  const prev = process.env.AGENT_MANAGER_DRAFT_COMMAND_STALL_MS;
  if (windowMs === undefined) delete process.env.AGENT_MANAGER_DRAFT_COMMAND_STALL_MS;
  else process.env.AGENT_MANAGER_DRAFT_COMMAND_STALL_MS = String(windowMs);
  try {
    const draft = buildWriteToolHandlers([dir], dir).run_bash;
    const chat = buildChatToolHandlers([dir], dir, dir).run_bash;
    fn({ draft: (command) => draft({ command }), chat: (command) => chat({ command }), handler: draft, chatHandler: chat });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_DRAFT_COMMAND_STALL_MS;
    else process.env.AGENT_MANAGER_DRAFT_COMMAND_STALL_MS = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('only the drafting handler is exempt from the tool time limit', () => {
  withRepo(undefined, ({ handler, chatHandler }) => {
    assert.equal(handler.endsOnlyWhenStuck, true);
    assert.equal(chatHandler.endsOnlyWhenStuck, undefined);
  });
});

test('a drafting command longer than 30 s with output completes under the default window', () => {
  withRepo(undefined, ({ draft }) => {
    const r = draft('for i in $(seq 33); do echo line-$i; sleep 1; done; echo end');
    assert.equal(r.exitCode, 0, JSON.stringify(r));
    assert.match(r.stdout, /line-33\nend/);
    assert.equal(r.timedOut, undefined);
  });
});

test('a stuck drafting command is ended and says so; its own status and output otherwise pass through', () => {
  withRepo(1000, ({ draft }) => {
    const from = Date.now();
    const stuck = draft('echo started; sleep 120');
    assert.equal(stuck.timedOut, true, JSON.stringify(stuck));
    assert.equal(stuck.exitCode, 124);
    assert.equal(stuck.stoppedBecause, STUCK);
    assert.match(stuck.stdout, /started/);
    assert.ok(Date.now() - from < 60000, 'ended long before the sleep was over');
    const own = draft('echo out; echo err >&2; exit 7');
    assert.equal(own.exitCode, 7);
    assert.equal(own.timedOut, false);
    assert.equal(own.stoppedBecause, undefined);
    assert.match(own.stderr, /err/);
    assert.equal(draft('exit 124').timedOut, false);
  });
});

test('a silent drafting command that only uses the processor is stuck; one that prints each step, or writes to a file, is not', () => {
  withRepo(1000, ({ draft }) => {
    // The loop ends by itself after 30 s, so a broken supervisor cannot leave it running.
    const busy = draft('end=$((SECONDS+30)); while [ $SECONDS -lt $end ]; do :; done; echo done');
    assert.equal(busy.stoppedBecause, STUCK, JSON.stringify(busy));
    assert.equal(busy.exitCode, 124);
    const printing = draft('for i in 1 2 3 4 5; do end=$((SECONDS+1)); while [ $SECONDS -lt $end ]; do :; done; echo case-$i; done | tail -n 2');
    assert.equal(printing.exitCode, 0, JSON.stringify(printing));
    assert.match(printing.stdout, /case-5/);
    const writing = draft('for i in $(seq 10); do head -c 8192 /dev/zero >> f; sleep 0.5; done; echo done');
    assert.equal(writing.exitCode, 0, JSON.stringify(writing));
  });
});

test('the chat keeps its fixed limit: the drafting window does not touch it, and a command over 30 s is ended even with output', () => {
  withRepo(1000, ({ chat }) => {
    const quiet = chat('sleep 4; echo done');
    assert.equal(quiet.exitCode, 0, JSON.stringify(quiet));
    const long = chat('for i in $(seq 40); do echo $i; sleep 1; done');
    // As before this change, the chat's limit shows as ETIMEDOUT in stderr with no exit status.
    assert.match(long.stderr, /ETIMEDOUT/, JSON.stringify(long));
    assert.equal(long.exitCode, null);
    assert.equal(long.stoppedBecause, undefined);
  });
});
