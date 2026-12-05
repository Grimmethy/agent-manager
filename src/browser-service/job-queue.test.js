'use strict';
// Run: node --test src/browser-service/job-queue.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { createJobQueue } = require('./job-queue.js');

function job(jobId, extra) {
  return Object.assign({ jobId, profile: 'default', allowedUrls: ['https://example.com/'], mayPress: [], steps: [] }, extra || {});
}

test('submit then acquire grants the submitted job', () => {
  const q = createJobQueue();
  const a = job('a');
  q.submit(a);
  assert.equal(q.acquire(), a);
});

test('submit rejects mayPress entries other than send or submit', () => {
  const q = createJobQueue();
  assert.throws(() => q.submit(job('x', { mayPress: ['press'] })), /mayPress/);
  assert.throws(() => q.submit(job('y', { mayPress: ['send', 'click'] })), /mayPress/);
  assert.doesNotThrow(() => q.submit(job('z', { mayPress: ['send', 'submit'] })));
});

test('submit rejects duplicate jobId while queued and while leased', () => {
  const q = createJobQueue();
  q.submit(job('a'));
  assert.throws(() => q.submit(job('a')), /duplicate jobId/);
  q.acquire();
  assert.throws(() => q.submit(job('a')), /duplicate jobId/);
});

test('second acquire while leased returns null', () => {
  const q = createJobQueue();
  q.submit(job('a'));
  q.submit(job('b'));
  assert.equal(q.acquire().jobId, 'a');
  assert.equal(q.acquire(), null);
});

test('release by non-holder returns false and leaves lease intact', () => {
  const q = createJobQueue();
  q.submit(job('a'));
  q.submit(job('b'));
  q.acquire();
  assert.equal(q.release('b'), false);
  assert.equal(q.acquire(), null);
  assert.equal(q.release('a'), true);
});

test('release by holder grants next FIFO job; events fire in order', () => {
  const q = createJobQueue();
  const seen = [];
  for (const name of ['queued', 'leased', 'released']) {
    q.events.on(name, (payload) => seen.push([name, typeof payload === 'string' ? payload : payload.jobId]));
  }
  q.submit(job('a'));
  q.submit(job('b'));
  q.acquire();
  assert.equal(q.release('a'), true);
  assert.deepEqual(seen, [
    ['queued', 'a'],
    ['queued', 'b'],
    ['leased', 'a'],
    ['released', 'a'],
    ['leased', 'b'],
  ]);
});
