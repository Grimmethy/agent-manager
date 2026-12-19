'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('../src/dispatch-queue-store');

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

function validEntry(id, overrides = {}) {
  return {
    id,
    taskId: `task-${id.slice(0, 4)}`,
    project: 'agent-manager',
    laneTypes: ['ornith'],
    size: 'normal',
    reason: 'test',
    ...overrides,
  };
}

// Points the queue at a fresh temp file and restores the environment afterwards.
function isolate(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-queue-test-'));
  const file = path.join(dir, 'dispatch-queue.json');
  const prevQueue = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = file;
  t.after(() => {
    if (prevQueue === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE;
    else process.env.AGENT_MANAGER_DISPATCH_QUEUE = prevQueue;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return file;
}

test('default path is HOME/.local/state/agent-manager/dispatch-queue.json when env is unset', (t) => {
  const prevQueue = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  const prevHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-queue-home-'));
  delete process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.HOME = home;
  t.after(() => {
    if (prevQueue === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE;
    else process.env.AGENT_MANAGER_DISPATCH_QUEUE = prevQueue;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  assert.equal(
    store.queuePath(),
    path.join(home, '.local', 'state', 'agent-manager', 'dispatch-queue.json'),
  );
});

test('AGENT_MANAGER_DISPATCH_QUEUE overrides the default path', (t) => {
  const file = isolate(t);
  assert.equal(store.queuePath(), file);
});

test('a missing queue file reads as an empty array', (t) => {
  isolate(t);
  assert.deepEqual(store.readQueue(), []);
});

test('write then read keeps array order', (t) => {
  isolate(t);
  const entries = [validEntry(UUID_B), validEntry(UUID_A, { size: 'tiny', laneTypes: ['haiku', 'node'] })];
  store.writeQueue(entries);
  assert.deepEqual(store.readQueue(), entries);
});

test('an invalid entry throws on write and leaves the file byte-for-byte unchanged', (t) => {
  const file = isolate(t);
  store.writeQueue([validEntry(UUID_A)]);
  const before = fs.readFileSync(file);
  assert.throws(() => store.writeQueue([validEntry(UUID_B, { laneTypes: ['bogus'] })]), /laneTypes/);
  assert.throws(() => store.writeQueue([validEntry(UUID_B, { size: 'huge' })]), /size/);
  assert.throws(() => store.writeQueue([validEntry(UUID_B, { surprise: 1 })]), /unknown key/);
  const after = fs.readFileSync(file);
  assert.ok(before.equals(after), 'queue file changed after a rejected write');
});

test('a corrupt queue file throws on read instead of returning []', (t) => {
  const file = isolate(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{not json');
  assert.throws(() => store.readQueue(), /not valid JSON/);
});

test('a non-array queue file throws on read', (t) => {
  const file = isolate(t);
  fs.writeFileSync(file, JSON.stringify({ entries: [] }));
  assert.throws(() => store.readQueue(), /JSON array/);
});

test('validateEntry accepts a valid entry and reports problems for a bad one', () => {
  assert.deepEqual(store.validateEntry(validEntry(UUID_A)), []);
  assert.ok(store.validateEntry(validEntry('not-a-uuid')).length > 0);
  assert.ok(store.validateEntry(validEntry(UUID_A, { laneTypes: [] })).length > 0);
  assert.ok(store.validateEntry(validEntry(UUID_A, { claimedAt: 'yesterday' })).length > 0);
});
