'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  classifyReviewFailure,
  nextBackoffMs,
  computeResumeAt,
  isLegacyPlanLimitBlock,
  formatWaitingStatus,
} = require('../src/lib/review-capacity.js');

// Fixed clock: every time-dependent call receives this nowMs explicitly.
const NOW_MS = Date.UTC(2026, 11, 27, 12, 0, 0);
const FUTURE_ISO = '2027-01-01T00:00:00.000Z';
const PAST_ISO = '2026-12-26T00:00:00.000Z';

let tmpRoot;
let savedHome;
let savedFetch;
let fetchCalls;

beforeEach(() => {
  // Isolated HOME and state directory; nothing is written outside this temp tree.
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'review-capacity-test-'));
  fs.mkdirSync(path.join(tmpRoot, 'home'));
  fs.mkdirSync(path.join(tmpRoot, 'state'));
  savedHome = process.env.HOME;
  process.env.HOME = path.join(tmpRoot, 'home');
  // No network: any fetch is recorded and rejected.
  savedFetch = globalThis.fetch;
  fetchCalls = [];
  globalThis.fetch = async (...args) => {
    fetchCalls.push(args);
    throw new Error('network disabled in tests');
  };
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  assert.equal(fetchCalls.length, 0, 'no network calls expected');
});

// ---- classifyReviewFailure ----

test('HTTP 429 plan-limit with a future resetsAt is capacity with that reset time', () => {
  const body = JSON.stringify({ error: { type: 'plan-limit', resetsAt: FUTURE_ISO } });
  const out = classifyReviewFailure({ status: 429, body });
  assert.deepEqual(out, { kind: 'capacity', resetsAt: FUTURE_ISO });
});

test('HTTP 429 plan-limit without resetsAt is capacity with no reset time', () => {
  const body = JSON.stringify({ error: { type: 'plan-limit' } });
  const out = classifyReviewFailure({ status: 429, body });
  assert.deepEqual(out, { kind: 'capacity' });
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'resetsAt'), false);
});

test('HTTP 429 status alone (no plan-limit wording) is still capacity', () => {
  const out = classifyReviewFailure({ status: 429, body: 'overloaded' });
  assert.deepEqual(out, { kind: 'capacity' });
});

test('HTTP 500 is an ordinary failure, not capacity', () => {
  assert.deepEqual(classifyReviewFailure({ status: 500, body: 'internal server error' }), { kind: 'failure' });
  assert.deepEqual(classifyReviewFailure({ status: '500', body: 'internal server error' }), { kind: 'failure' });
});

test('invalid output is classified as failure', () => {
  assert.deepEqual(classifyReviewFailure(null), { kind: 'failure' });
  assert.deepEqual(classifyReviewFailure(undefined), { kind: 'failure' });
  assert.deepEqual(classifyReviewFailure(42), { kind: 'failure' });
  assert.deepEqual(classifyReviewFailure('plain failure text'), { kind: 'failure' });
  assert.deepEqual(classifyReviewFailure({ body: '{malformed' }), { kind: 'failure' });
});

test('a throwing result object falls back to failure', () => {
  const hostile = {
    get status() {
      throw new Error('boom');
    },
  };
  assert.deepEqual(classifyReviewFailure(hostile), { kind: 'failure' });
});

test('numeric resetsAt is read as seconds below 1e12 and as milliseconds at or above it', () => {
  const expected = '2001-09-09T01:46:40.000Z';
  const sec = classifyReviewFailure({ status: 429, body: JSON.stringify({ error: { type: 'plan-limit', resetsAt: 1000000000 } }) });
  assert.deepEqual(sec, { kind: 'capacity', resetsAt: expected });
  const ms = classifyReviewFailure({ status: 429, body: JSON.stringify({ error: { type: 'plan-limit', resetsAt: 1000000000000 } }) });
  assert.deepEqual(ms, { kind: 'capacity', resetsAt: expected });
});

test('a seconds value just under the 1e12 cut-over is still read as seconds', () => {
  const out = classifyReviewFailure({ status: 429, body: JSON.stringify({ resetsAt: 999999999999 }) });
  assert.equal(out.kind, 'capacity');
  assert.equal(Date.parse(out.resetsAt), 999999999999000);
});

test('a top-level resetsAt takes precedence over a nested error.resetsAt', () => {
  const body = JSON.stringify({ error: { resetsAt: FUTURE_ISO }, resetsAt: PAST_ISO });
  assert.deepEqual(classifyReviewFailure({ status: 429, body }), { kind: 'capacity', resetsAt: PAST_ISO });
});

// ---- nextBackoffMs ----

test('backoff starts at one minute and doubles per step', () => {
  assert.equal(nextBackoffMs(0), 60 * 1000);
  assert.equal(nextBackoffMs(1), 2 * 60 * 1000);
  assert.equal(nextBackoffMs(2), 4 * 60 * 1000);
  assert.equal(nextBackoffMs(3), 8 * 60 * 1000);
  assert.equal(nextBackoffMs(5), 32 * 60 * 1000);
});

test('backoff is capped at one hour', () => {
  assert.equal(nextBackoffMs(6), 60 * 60 * 1000);
  assert.equal(nextBackoffMs(50), 60 * 60 * 1000);
  assert.equal(nextBackoffMs(100), 60 * 60 * 1000);
});

test('backoff never decreases and never exceeds the cap', () => {
  let prev = 0;
  for (let step = 0; step <= 30; step += 1) {
    const ms = nextBackoffMs(step);
    assert.ok(Number.isFinite(ms));
    assert.ok(ms >= prev, `step ${step} decreased`);
    assert.ok(ms <= 60 * 60 * 1000, `step ${step} exceeded cap`);
    prev = ms;
  }
});

test('non-numeric backoff step falls back to the base delay', () => {
  assert.equal(nextBackoffMs(undefined), 60 * 1000);
  assert.equal(nextBackoffMs(NaN), 60 * 1000);
});

// ---- computeResumeAt ----

test('computeResumeAt uses a future reported resetsAt', () => {
  const out = computeResumeAt({ kind: 'capacity', resetsAt: FUTURE_ISO }, NOW_MS, 3);
  assert.equal(out, FUTURE_ISO);
});

test('computeResumeAt ignores a past resetsAt and uses backoff', () => {
  const out = computeResumeAt({ kind: 'capacity', resetsAt: PAST_ISO }, NOW_MS, 3);
  assert.equal(out, new Date(NOW_MS + nextBackoffMs(3)).toISOString());
});

test('computeResumeAt without resetsAt uses backoff from nowMs', () => {
  const out = computeResumeAt({ kind: 'capacity' }, NOW_MS, 0);
  assert.equal(out, new Date(NOW_MS + 60 * 1000).toISOString());
});

test('computeResumeAt rejects a non-finite nowMs', () => {
  assert.throws(() => computeResumeAt({ kind: 'capacity' }, NaN, 0), TypeError);
});

// ---- isLegacyPlanLimitBlock ----

function legacyReason(iso) {
  return `review call failed 3 times in a row: plan-limit, five-hour limit reached {"resetsAt":"${iso}"}`;
}

test('legacy block with a reset time after now is recognised', () => {
  const out = isLegacyPlanLimitBlock(legacyReason(FUTURE_ISO));
  assert.deepEqual(out, { legacy: true, resetsAt: FUTURE_ISO });
  assert.ok(Date.parse(out.resetsAt) > NOW_MS);
});

test('legacy block with a reset time before now is recognised and keeps its past time', () => {
  const out = isLegacyPlanLimitBlock(legacyReason(PAST_ISO));
  assert.deepEqual(out, { legacy: true, resetsAt: PAST_ISO });
  assert.ok(Date.parse(out.resetsAt) < NOW_MS);
});

test('legacy block past and future reset times resolve correctly against now', () => {
  const past = isLegacyPlanLimitBlock(legacyReason(PAST_ISO));
  const future = isLegacyPlanLimitBlock(legacyReason(FUTURE_ISO));
  // A past reset is not waited on; the backoff applies instead.
  assert.equal(
    computeResumeAt({ kind: 'capacity', resetsAt: past.resetsAt }, NOW_MS, 0),
    new Date(NOW_MS + 60 * 1000).toISOString(),
  );
  // A future reset is honoured exactly.
  assert.equal(computeResumeAt({ kind: 'capacity', resetsAt: future.resetsAt }, NOW_MS, 0), FUTURE_ISO);
});

test('non-legacy reasons are not recognised', () => {
  assert.deepEqual(isLegacyPlanLimitBlock('review call failed 3 times in a row: connection reset'), { legacy: false });
  assert.deepEqual(isLegacyPlanLimitBlock('plan-limit five-hour limit reached'), { legacy: false });
  assert.deepEqual(isLegacyPlanLimitBlock(undefined), { legacy: false });
});

// ---- formatWaitingStatus ----

test('waiting status with backoff names the provider limit and the approximate reset time', () => {
  const text = formatWaitingStatus({ waitingOn: 'provider-limit', resumeAt: FUTURE_ISO, backoffStep: 2 });
  assert.ok(text.includes('provider limit'), text);
  assert.ok(text.includes('backoff step 2'), text);
  assert.ok(text.includes(`resumes ~${FUTURE_ISO}`), text);
});

test('waiting status with an exact reset names the plan limit and the exact reset time', () => {
  const text = formatWaitingStatus({ waitingOn: 'provider-limit', resumeAt: FUTURE_ISO });
  assert.ok(text.includes('provider limit'), text);
  assert.ok(text.includes('plan limit'), text);
  assert.ok(text.includes(`resumes ${FUTURE_ISO}`), text);
  assert.equal(text.includes('~'), false, text);
});

test('tasks not waiting on a provider limit get an empty status', () => {
  assert.equal(formatWaitingStatus({ waitingOn: 'other', resumeAt: FUTURE_ISO }), '');
  assert.equal(formatWaitingStatus(null), '');
});
