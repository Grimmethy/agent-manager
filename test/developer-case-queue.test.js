'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDeveloperCaseQueue } = require('../src/developer-case-queue.js');

function feature(taskId, featureId, causeClass = 'context-cut-off', attempt = 1) {
  return { taskId, featureId, causeClass, attempt, level: 'feature-developer' };
}

function general(taskId, causeClass, module, attempt = 1) {
  return { taskId, featureId: `F-${taskId}`, causeClass, module, attempt, level: 'general-developer' };
}

test('two features with the same causeClass open two separate cases, because the key includes taskId', () => {
  const q = createDeveloperCaseQueue();
  const a = q.enqueue(feature('T-1', 'F-1'));
  const b = q.enqueue(feature('T-2', 'F-2'));
  assert.equal(a.status, 'queued');
  assert.equal(b.status, 'queued');
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.key, b.key);
  assert.equal(q.stats().pending, 2);
  assert.equal(q.stats().linkedCount, 0);
  assert.equal(q.claimNext().caseInput.taskId, 'T-1');
  assert.equal(q.claimNext().caseInput.taskId, 'T-2');
});

test('one shared fault across two features opens exactly one general-developer case; later matches link to it', () => {
  const q = createDeveloperCaseQueue();
  const first = q.enqueue(general('T-1', 'wall-clock', 'lib/cache.js'));
  const second = q.enqueue(general('T-2', 'wall-clock', 'lib/cache.js'));
  assert.equal(first.status, 'queued');
  assert.equal(second.status, 'linked');
  assert.equal(second.into, first.id);
  assert.equal(q.stats().linkedCount, 1);
  assert.equal(q.stats().pending, 1);
  const third = q.enqueue(general('T-3', 'wall-clock', 'lib/other.js'));
  assert.equal(third.status, 'queued');
  assert.equal(q.stats().pending, 2);
});

test('a feature-developer case is never linked into an open shared fault, even with the same causeClass', () => {
  const q = createDeveloperCaseQueue();
  const shared = q.enqueue(general('T-1', 'shared-x', 'm'));
  const own = q.enqueue(feature('T-2', 'F-2', 'shared-x'));
  assert.equal(own.status, 'queued');
  assert.notEqual(own.id, shared.id);
  assert.equal(q.stats().linkedCount, 0);
  assert.equal(q.stats().pending, 2);
});

test('a second case for the same feature waits while the first is active, and is claimed after release', () => {
  const q = createDeveloperCaseQueue();
  q.enqueue(feature('T-1', 'F-1'));
  q.enqueue(feature('T-2', 'F-1'));
  const first = q.claimNext();
  assert.equal(first.caseInput.taskId, 'T-1');
  assert.equal(q.claimNext(), null);
  assert.equal(q.stats().pending, 1);
  assert.equal(q.release(first), true);
  assert.equal(q.claimNext().caseInput.taskId, 'T-2');
});

test('cases enqueued while no developer is free stay pending, are never dropped, and are claimed in order', () => {
  const q = createDeveloperCaseQueue();
  q.enqueue(feature('T-0', 'F-1'));
  const busy = q.claimNext();
  q.enqueue(feature('T-1', 'F-1'));
  q.enqueue(feature('T-2', 'F-1'));
  q.enqueue(feature('T-3', 'F-1'));
  assert.equal(q.claimNext(), null);
  assert.equal(q.stats().pending, 3);
  q.release(busy);
  const order = [];
  for (let i = 0; i < 3; i += 1) {
    const c = q.claimNext();
    order.push(c.caseInput.taskId);
    q.release(c);
  }
  assert.deepEqual(order, ['T-1', 'T-2', 'T-3']);
  assert.equal(q.stats().pending, 0);
});

test('developer cases are claimed before new drafts', () => {
  const q = createDeveloperCaseQueue();
  q.enqueue({ taskId: 'T-9', causeClass: 'stopped-early', level: 'design-gap' });
  q.enqueue(feature('T-1', 'F-1'));
  const drafts = ['draft-A'];
  const nextWork = () => q.claimNext() || drafts.shift();
  assert.equal(nextWork().caseInput.taskId, 'T-1');
  assert.equal(nextWork(), 'draft-A');
  assert.equal(q.stats().pending, 1);
});

test('a malformed case throws and is not queued', () => {
  const q = createDeveloperCaseQueue();
  assert.throws(() => q.enqueue({ taskId: 'T-1', causeClass: 'x', level: 'nonsense' }), TypeError);
  assert.throws(() => q.enqueue({ taskId: 'T-1', causeClass: 'x', level: 'general-developer' }), TypeError);
  assert.throws(() => q.enqueue(null), TypeError);
  assert.equal(q.stats().pending, 0);
});

test('releasing the same claim twice is a no-op', () => {
  const q = createDeveloperCaseQueue();
  q.enqueue(feature('T-1', 'F-1'));
  const c = q.claimNext();
  assert.equal(q.release(c), true);
  assert.equal(q.release(c), false);
});
