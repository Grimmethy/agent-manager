'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for scripts/dispatch-claim.js. Each test points AGENT_MANAGER_DISPATCH_QUEUE at a temp
// directory (never the real ~/.local/state) and runs the CLI as a child process.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, 'dispatch-claim.js');

function tempQueue() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-claim-test-'));
  return { dir, file: path.join(dir, 'dispatch-queue.json') };
}

function runCli(queueFile, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { AGENT_MANAGER_DISPATCH_QUEUE: queueFile }),
  });
}

function entry(id, taskId, laneTypes) {
  return { id: '11111111-1111-4111-8111-111111111111', taskId, project: 'p', laneTypes, size: 'tiny', reason: 'test' };
}

test('entry for the lane type is printed and claimed', () => {
  const q = tempQueue();
  fs.writeFileSync(q.file, JSON.stringify([entry('e1', 'T-ORN', ['ornith'])]));
  const res = runCli(q.file, ['worker-3090', 'ornith']);
  assert.strictEqual(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout.trim());
  assert.strictEqual(out.taskId, 'T-ORN');
  assert.strictEqual(out.claimedBy, 'worker-3090');
  const onDisk = JSON.parse(fs.readFileSync(q.file, 'utf8'));
  assert.strictEqual(onDisk[0].claimedBy, 'worker-3090');
});

test('empty queue prints nothing and exits 0', () => {
  const q = tempQueue();
  fs.writeFileSync(q.file, JSON.stringify([]));
  const res = runCli(q.file, ['worker-3090', 'ornith']);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout, '');
});

test('entry for another lane type is not returned', () => {
  const q = tempQueue();
  fs.writeFileSync(q.file, JSON.stringify([entry('e1', 'T-HAIKU', ['haiku'])]));
  const res = runCli(q.file, ['worker-3090', 'ornith']);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout, '');
  const onDisk = JSON.parse(fs.readFileSync(q.file, 'utf8'));
  assert.strictEqual(onDisk[0].claimedBy, undefined);
});

// FF-12: a lane passes over entries it found not claimable in their own project a moment ago (AGENT_MANAGER_DISPATCH_SKIP).
test('AGENT_MANAGER_DISPATCH_SKIP: a listed entry is passed over (left unclaimed) and the next one is claimed', () => {
  const q = tempQueue();
  fs.writeFileSync(q.file, JSON.stringify([entry('e1', 'T-STUCK', ['ornith']), Object.assign(entry('e2', 'T-NEXT', ['ornith']), { id: '22222222-2222-4222-8222-222222222222' })]));
  const res = spawnSync(process.execPath, [CLI, 'worker-3090', 'ornith'], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { AGENT_MANAGER_DISPATCH_QUEUE: q.file, AGENT_MANAGER_DISPATCH_SKIP: 'T-OTHER, T-STUCK' }),
  });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(JSON.parse(res.stdout.trim()).taskId, 'T-NEXT');
  const onDisk = JSON.parse(fs.readFileSync(q.file, 'utf8'));
  assert.strictEqual(onDisk[0].claimedBy, undefined);
  assert.strictEqual(onDisk[1].claimedBy, 'worker-3090');
});

test('AGENT_MANAGER_DISPATCH_SKIP empty or unset: nothing is passed over', () => {
  const q = tempQueue();
  fs.writeFileSync(q.file, JSON.stringify([entry('e1', 'T-FIRST', ['ornith'])]));
  const res = spawnSync(process.execPath, [CLI, 'worker-3090', 'ornith'], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { AGENT_MANAGER_DISPATCH_QUEUE: q.file, AGENT_MANAGER_DISPATCH_SKIP: '' }),
  });
  assert.strictEqual(JSON.parse(res.stdout.trim()).taskId, 'T-FIRST');
  assert.deepStrictEqual(require('./dispatch-claim.js').skipList(' a, ,b '), ['a', 'b']);
  assert.deepStrictEqual(require('./dispatch-claim.js').skipList(undefined), []);
});

// A fresh dispatch-queue.lock next to the queue file makes the claim throw DISPATCH_LOCK_BUSY: exit 3, nothing on stdout.
test('busy dispatch-queue.lock: exits 3 with empty stdout, and exits 0 with empty stdout once the lock is removed', () => {
  const q = tempQueue();
  fs.writeFileSync(q.file, JSON.stringify([]));
  const lock = path.join(q.dir, 'dispatch-queue.lock');
  fs.writeFileSync(lock, '');
  const busy = runCli(q.file, ['worker-3090', 'ornith']);
  assert.strictEqual(busy.status, 3, busy.stderr);
  assert.strictEqual(busy.stdout, '');
  fs.unlinkSync(lock);
  const free = runCli(q.file, ['worker-3090', 'ornith']);
  assert.strictEqual(free.status, 0, free.stderr);
  assert.strictEqual(free.stdout, '');
});

// A busy lock exits 3 and names the lock on stderr; the claim is not made and the queue is untouched.
test('busy lock: exit 3, stderr names the lock, stdout empty, entry left unclaimed', () => {
  const q = tempQueue();
  fs.writeFileSync(q.file, JSON.stringify([entry('e1', 'T-LOCKED', ['ornith'])]));
  fs.writeFileSync(path.join(q.dir, 'dispatch-queue.lock'), '');
  const res = runCli(q.file, ['worker-3090', 'ornith']);
  assert.strictEqual(res.status, 3, res.stderr);
  assert.strictEqual(res.stdout, '');
  assert.match(res.stderr, /^dispatch-claim: dispatch queue lock busy:/);
  const onDisk = JSON.parse(fs.readFileSync(q.file, 'utf8'));
  assert.strictEqual(onDisk[0].claimedBy, undefined);
});

// An unexpected error (here a corrupt queue file, which readQueue throws on) exits 1, not 3, with a stderr line and no stdout.
test('corrupt queue file: unexpected error exits 1 with stderr line and empty stdout', () => {
  const q = tempQueue();
  fs.writeFileSync(q.file, 'not json');
  const res = runCli(q.file, ['worker-3090', 'ornith']);
  assert.strictEqual(res.status, 1, res.stderr);
  assert.strictEqual(res.stdout, '');
  assert.match(res.stderr, /^dispatch-claim: /);
});

// Usage errors: fewer than two arguments exits 2 with a usage line, before any queue is read.
test('usage error: missing instanceId or laneType exits 2 with usage line and empty stdout', () => {
  const q = tempQueue();
  for (const args of [[], ['worker-3090']]) {
    const res = runCli(q.file, args);
    assert.strictEqual(res.status, 2, res.stderr);
    assert.strictEqual(res.stdout, '');
    assert.match(res.stderr, /usage:/);
  }
});
