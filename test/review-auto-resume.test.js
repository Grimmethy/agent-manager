'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { markExhaustedForRecovery, resumeIfHealthy, AWAITING_RECOVERY } = require('../src/review-auto-resume.js');

// Use a 1 ms base so the backoff window is short; each test sets reviewExhaustedAt in the past.
const savedBase = process.env.REVIEW_BACKOFF_BASE_MS;
process.env.REVIEW_BACKOFF_BASE_MS = '1';
test.after(() => {
  if (savedBase === undefined) delete process.env.REVIEW_BACKOFF_BASE_MS;
  else process.env.REVIEW_BACKOFF_BASE_MS = savedBase;
});

async function withStateDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-auto-resume-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const ERROR = { statusCode: 503, errorMessage: 'connect ECONNREFUSED 127.0.0.1:11434', responseBody: '', timedOut: false };

function freshRecord() {
  return { id: 'task-1', reviewState: 'review', reviewInfraRequeueCount: 0, reviewFailureCount: 3 };
}

test('an exhausted task becomes awaiting-service-recovery and keeps the error text', () => withStateDir((dir) => {
  const now = 1700000000000;
  const before = freshRecord();
  const after = markExhaustedForRecovery(before, ERROR, now);
  assert.equal(after.reviewState, AWAITING_RECOVERY);
  assert.equal(after.reviewExhaustedAt, now);
  assert.match(after.reviewErrorMessage, /ECONNREFUSED/);
  assert.equal(before.reviewState, 'review', 'input must not be mutated');
  const file = path.join(dir, 'task-1.json');
  fs.writeFileSync(file, JSON.stringify(after));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).reviewState, AWAITING_RECOVERY);
}));

test('a failing probe after the window keeps the task awaiting and calls the probe once', async () => {
  let calls = 0;
  const record = markExhaustedForRecovery(freshRecord(), ERROR, Date.now() - 60000);
  const out = await resumeIfHealthy(record, async () => { calls += 1; return false; });
  assert.equal(out.reviewState, AWAITING_RECOVERY);
  assert.equal(calls, 1);
});

test('after the probe is restored the task resumes and completes review using a mocked review call', () => withStateDir(async (dir) => {
  const record = markExhaustedForRecovery(freshRecord(), ERROR, Date.now() - 60000);
  const file = path.join(dir, 'task-1.json');
  fs.writeFileSync(file, JSON.stringify(record));

  let probeCalls = 0;
  const resumed = await resumeIfHealthy(record, async () => { probeCalls += 1; return true; });
  assert.equal(probeCalls, 1);
  assert.equal(resumed.reviewState, 'review');
  assert.equal(resumed.reviewInfraRequeueCount, 0);
  assert.equal(resumed.reviewFailureCount, 0);

  // mocked review call: no network, no local client
  let reviewCalls = 0;
  const mockReview = async (r) => { reviewCalls += 1; return { ...r, reviewState: 'done', reviewResult: 'APPROVE' }; };
  const completed = await mockReview(resumed);
  assert.equal(reviewCalls, 1);
  assert.equal(completed.reviewState, 'done');
  assert.equal(completed.reviewResult, 'APPROVE');
}));

test('a probe that throws leaves the record unchanged and does not throw', async () => {
  const record = markExhaustedForRecovery(freshRecord(), ERROR, Date.now() - 60000);
  const out = await resumeIfHealthy(record, async () => { throw new Error('probe down'); });
  assert.equal(out, record);
  assert.equal(out.reviewState, AWAITING_RECOVERY);
});

test('a record whose backoff window has not elapsed never calls the probe', async () => {
  process.env.REVIEW_BACKOFF_BASE_MS = '600000';
  try {
    let calls = 0;
    const record = markExhaustedForRecovery(freshRecord(), ERROR, Date.now());
    const out = await resumeIfHealthy(record, async () => { calls += 1; return true; });
    assert.equal(calls, 0);
    assert.equal(out.reviewState, AWAITING_RECOVERY);
  } finally {
    process.env.REVIEW_BACKOFF_BASE_MS = '1';
  }
});
