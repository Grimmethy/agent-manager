'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for the FF-1a dispatch-queue store. Run on demand: node --test src/dispatch-queue-store.test.js
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./dispatch-queue-store');

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';

function makeEntry(overrides = {}) {
  return {
    id: ID_A,
    taskId: 'task-1',
    project: 'agent-manager',
    laneTypes: ['haiku'],
    size: 'normal',
    reason: 'test entry',
    ...overrides,
  };
}

let tmpDir;
let previousEnv;
let queueFile;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dq-store-test-'));
  queueFile = path.join(tmpDir, 'queue.json');
  previousEnv = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = queueFile;
});

afterEach(() => {
  if (previousEnv === undefined) {
    delete process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  } else {
    process.env.AGENT_MANAGER_DISPATCH_QUEUE = previousEnv;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('dispatch-queue store', () => {
  it('readQueue returns an empty array when no queue file exists', () => {
    assert.equal(fs.existsSync(queueFile), false);
    assert.deepEqual(store.readQueue(), []);
  });

  it('writeQueue persists entries and readQueue returns them', () => {
    const entry = makeEntry();
    store.writeQueue([entry]);
    assert.deepEqual(store.readQueue(), [entry]);
  });

  it('schema rejects an entry missing taskId', () => {
    const entry = makeEntry();
    delete entry.taskId;
    const problems = store.validateEntry(entry);
    assert.ok(problems.length > 0);
    assert.ok(problems.some((p) => p.includes('taskId')));
    assert.throws(() => store.writeQueue([entry]));
    assert.equal(fs.existsSync(queueFile), false);
  });

  it('schema rejects invalid laneTypes', () => {
    const bad = makeEntry({ laneTypes: ['not-a-lane'] });
    assert.ok(store.validateEntry(bad).some((p) => p.includes('laneTypes')));
    const empty = makeEntry({ laneTypes: [] });
    assert.ok(store.validateEntry(empty).some((p) => p.includes('laneTypes')));
    assert.throws(() => store.writeQueue([bad]));
    assert.equal(fs.existsSync(queueFile), false);
  });

  it('schema rejects an invalid size', () => {
    const bad = makeEntry({ size: 'huge' });
    assert.ok(store.validateEntry(bad).some((p) => p.includes('size')));
    assert.throws(() => store.writeQueue([bad]));
    assert.equal(fs.existsSync(queueFile), false);
  });

  it('sequential writeQueue calls leave the last write as the final state', () => {
    const first = makeEntry({ id: ID_A, taskId: 'task-first' });
    const second = makeEntry({ id: ID_B, taskId: 'task-second' });
    store.writeQueue([first]);
    store.writeQueue([second]);
    assert.deepEqual(store.readQueue(), [second]);
  });
});
