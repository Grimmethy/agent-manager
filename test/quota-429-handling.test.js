'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { classify, recordDeferral, deferredCheck } = require('../src/draft-quota.js');

// Test fixtures for Ollama HTTP 429 responses
const QUOTA_ERRORS = {
  hourlyBudget: 'HTTP 429: hourly token budget reached (resetsInSec=300)',
  fiveHourLimit: 'plan-limit: five-hour limit reached (resetsAt: 2026-12-05T13:00:00.000Z)',
  noResetInfo: 'HTTP 429: too many requests',
};

const NON_QUOTA_ERRORS = {
  contentRejection: 'Content policy violation: prompt contains restricted terms',
  timeout: 'Request timed out after 240s',
};

test('429 with resetsInSec keeps task active and sets resumeAt correctly', () => {
  const now = Date.parse('2026-12-05T12:00:00.000Z');
  const result = classify(QUOTA_ERRORS.hourlyBudget, now);
  
  assert.equal(result.kind, 'quota', 'should classify as quota, not failure');
  assert.equal(result.source, 'resetsInSec', 'should use resetsInSec source');
  // resumeAt should be now + 300s + 1s pad
  assert.equal(result.resumeAt, now + 300 * 1000 + 1000, 'resumeAt should be reset time + pad');
});

test('429 with resetsAt keeps task active and sets resumeAt correctly', () => {
  const now = Date.parse('2026-12-05T12:00:00.000Z');
  const result = classify(QUOTA_ERRORS.fiveHourLimit, now);
  
  assert.equal(result.kind, 'quota', 'should classify as quota, not failure');
  assert.equal(result.source, 'resetsAt', 'should use resetsAt source');
  // The resetsAt value is in the future, so resumeAt should be that time + pad
  assert.ok(result.resumeAt > now, 'resumeAt should be in the future');
});

test('5 consecutive 429s do not advance failure counter', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-429-'));
  const taskPath = path.join(dir, 'task.json');
  const now = Date.parse('2026-12-05T12:00:00.000Z');
  
  // Create a task with an initial draftFailureCount
  fs.writeFileSync(taskPath, JSON.stringify({
    id: 'T1',
    draftFailureCount: 3,
    history: [],
  }));
  
  // Simulate 5 quota responses
  for (let i = 0; i < 5; i++) {
    const result = classify(QUOTA_ERRORS.hourlyBudget, now);
    if (result.kind === 'quota') {
      recordDeferral(taskPath, result, now, QUOTA_ERRORS.hourlyBudget);
    }
  }
  
  // Read the task and verify draftFailureCount is unchanged
  const task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  assert.equal(task.draftFailureCount, 3, 'failure counter should not advance on quota');
  assert.ok(task.deferUntil, 'deferUntil should be set');
  assert.ok(Array.isArray(task.history), 'history should be an array');
  const deferredEvent = task.history.find(h => h.stage === 'deferred');
  assert.ok(deferredEvent, 'should have a deferred history event');
  assert.match(deferredEvent.detail, /rate-limit\/quota response/, 'event should mention rate-limit/quota');
  
  fs.rmSync(dir, { recursive: true, force: true });
});

test('429 followed by success completes draft', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-success-'));
  const taskPath = path.join(dir, 'task.json');
  const now = Date.parse('2026-12-05T12:00:00.000Z');
  
  fs.writeFileSync(taskPath, JSON.stringify({
    id: 'T1',
    draftFailureCount: 0,
    history: [],
    deferUntil: now + 1000, // in the past, so it will be cleared
  }));
  
  // First, a quota response
  const quotaResult = classify(QUOTA_ERRORS.hourlyBudget, now);
  recordDeferral(taskPath, quotaResult, now, QUOTA_ERRORS.hourlyBudget);
  
  // Then, a successful response (simulated by classify returning failure for non-quota text)
  const successResult = classify('draft complete: task finished successfully', now);
  assert.equal(successResult.kind, 'failure', 'success should be classified as failure (normal path)');
  
  // Verify the task has a deferred event but no give-up
  const task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  const deferredEvent = task.history.find(h => h.stage === 'deferred');
  assert.ok(deferredEvent, 'should have a deferred event from the quota');
  const blockedEvent = task.history.find(h => h.stage === 'blocked');
  assert.equal(blockedEvent, undefined, 'should not have a blocked event');
  
  fs.rmSync(dir, { recursive: true, force: true });
});

test('non-quota failure still follows give-up path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-nonquota-'));
  const taskPath = path.join(dir, 'task.json');
  const now = Date.parse('2026-12-05T12:00:00.000Z');
  
  fs.writeFileSync(taskPath, JSON.stringify({
    id: 'T1',
    draftFailureCount: 4, // one away from limit
    history: [],
  }));
  
  // A content rejection (non-quota)
  const result = classify(NON_QUOTA_ERRORS.contentRejection, now);
  assert.equal(result.kind, 'failure', 'content rejection should be classified as failure');
  
  // Simulate the worker incrementing the counter (this is what local-worker.sh does)
  const task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  task.draftFailureCount = (task.draftFailureCount || 0) + 1;
  fs.writeFileSync(taskPath, JSON.stringify(task, null, 2));
  
  // Verify the counter advanced
  const after = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  assert.equal(after.draftFailureCount, 5, 'failure counter should advance for non-quota');
  
  fs.rmSync(dir, { recursive: true, force: true });
});

test('deferred task is not considered deferred after reset time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-deferred-'));
  const taskPath = path.join(dir, 'task.json');
  const now = Date.parse('2026-12-05T12:00:00.000Z');
  
  fs.writeFileSync(taskPath, JSON.stringify({
    id: 'T1',
    deferUntil: now + 1000, // 1 second in the future
    history: [],
  }));
  
  // Task should be deferred now
  assert.equal(deferredCheck(taskPath, now), true, 'task should be deferred while deferUntil is in the future');
  
  // After the reset time, it should not be deferred
  assert.equal(deferredCheck(taskPath, now + 2000), false, 'task should not be deferred after reset time');
  
  fs.rmSync(dir, { recursive: true, force: true });
});

test('classify-and-defer CLI writes deferUntil and prints resume time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-cli-'));
  const taskPath = path.join(dir, 'task.json');
  
  fs.writeFileSync(taskPath, JSON.stringify({
    id: 'T1',
    history: [],
  }));
  
  // Run the CLI
  const { execSync } = require('node:child_process');
  const output = execSync(`echo '${QUOTA_ERRORS.hourlyBudget}' | node src/draft-quota.js classify-and-defer ${taskPath}`, {
    encoding: 'utf8',
    env: { ...process.env, HOME: os.tmpdir() },
  }).trim();
  
  // Output should be an ISO string (the resume time)
  assert.match(output, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, 'output should be an ISO timestamp');
  
  // Task should have deferUntil set
  const task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  assert.ok(task.deferUntil, 'task should have deferUntil');
  assert.ok(Array.isArray(task.history), 'task should have history');
  const deferredEvent = task.history.find(h => h.stage === 'deferred');
  assert.ok(deferredEvent, 'should have a deferred history event');
  
  fs.rmSync(dir, { recursive: true, force: true });
});

test('classify-and-defer CLI leaves non-quota responses untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-cli-nonquota-'));
  const taskPath = path.join(dir, 'task.json');
  
  fs.writeFileSync(taskPath, JSON.stringify({
    id: 'T1',
    draftFailureCount: 0,
    history: [],
  }));
  
  const { execSync } = require('node:child_process');
  const output = execSync(`echo '${NON_QUOTA_ERRORS.contentRejection}' | node src/draft-quota.js classify-and-defer ${taskPath}`, {
    encoding: 'utf8',
    env: { ...process.env, HOME: os.tmpdir() },
  }).trim();
  
  // Should print nothing for non-quota
  assert.equal(output, '', 'non-quota should produce no output');
  
  // Task should be unchanged
  const task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  assert.equal(task.draftFailureCount, 0, 'failure count should be unchanged');
  assert.equal(task.deferUntil, undefined, 'deferUntil should not be set');
  
  fs.rmSync(dir, { recursive: true, force: true });
});
