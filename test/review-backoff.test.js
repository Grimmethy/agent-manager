'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  reviewBackoffBaseMs,
  reviewBackoffDelayMs,
  waitForReviewRecovery,
} = require('../src/review-outage-backoff.js');

// Fake sleep and probe only. Both append to one shared log so the order of waits and
// health checks can be asserted. Nothing here opens a socket.
function fakes(probeResult = true) {
  const log = [];
  const sleeps = [];
  const sleep = async (ms) => { sleeps.push(ms); log.push(`sleep:${ms}`); };
  const probe = async () => { log.push('probe'); return probeResult; };
  return { log, sleeps, sleep, probe };
}

function withEnv(value, fn) {
  const prev = process.env.REVIEW_BACKOFF_BASE_MS;
  if (value === undefined) delete process.env.REVIEW_BACKOFF_BASE_MS;
  else process.env.REVIEW_BACKOFF_BASE_MS = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.REVIEW_BACKOFF_BASE_MS;
    else process.env.REVIEW_BACKOFF_BASE_MS = prev;
  }
}

test('delays increase 30s, 60s, 120s with default base', () => {
  withEnv(undefined, () => {
    const base = reviewBackoffBaseMs();
    assert.equal(base, 30000);
    assert.deepEqual(
      [1, 2, 3].map((r) => reviewBackoffDelayMs(r, base)),
      [30000, 60000, 120000],
    );
  });
});

test('a health probe runs before each retry, with growing waits', async () => {
  const f = fakes(true);
  const base = withEnv(undefined, () => reviewBackoffBaseMs());
  for (let round = 1; round <= 3; round++) {
    const r = await waitForReviewRecovery({
      probe: f.probe,
      delayMs: reviewBackoffDelayMs(round, base),
      sleep: f.sleep,
    });
    assert.equal(r.healthy, true);
  }
  assert.deepEqual(f.sleeps, [30000, 60000, 120000]);
  assert.deepEqual(f.log, [
    'sleep:30000', 'probe',
    'sleep:60000', 'probe',
    'sleep:120000', 'probe',
  ]);
});

test('REVIEW_BACKOFF_BASE_MS overrides the base', () => {
  withEnv('1000', () => {
    const base = reviewBackoffBaseMs();
    assert.equal(base, 1000);
    assert.deepEqual(
      [1, 2, 3].map((r) => reviewBackoffDelayMs(r, base)),
      [1000, 2000, 4000],
    );
  });
});

test('a non-numeric or non-positive base falls back to 30000', () => {
  for (const bad of ['abc', '0', '-5', '']) {
    withEnv(bad, () => assert.equal(reviewBackoffBaseMs(), 30000, `value ${JSON.stringify(bad)}`));
  }
});

test('a throwing probe reports unhealthy and does not throw', async () => {
  const f = fakes();
  const probe = async () => { f.log.push('probe'); throw new Error('connection refused'); };
  const r = await waitForReviewRecovery({ probe, delayMs: 30000, sleep: f.sleep });
  assert.equal(r.healthy, false);
  assert.equal(r.error, 'connection refused');
  assert.deepEqual(f.log, ['sleep:30000', 'probe']);
});

test('an unhealthy probe result means the caller must not retry', async () => {
  const f = fakes(false);
  const r = await waitForReviewRecovery({ probe: f.probe, delayMs: 60000, sleep: f.sleep });
  assert.equal(r.healthy, false);
});

test('a round below 1 or non-integer is rejected', () => {
  assert.throws(() => reviewBackoffDelayMs(0, 30000), RangeError);
  assert.throws(() => reviewBackoffDelayMs(1.5, 30000), RangeError);
});
