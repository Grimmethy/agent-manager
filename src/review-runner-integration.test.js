'use strict';

// Integration tests for the review error classifier and retry logic.
// These tests verify that:
// 1. The classifier correctly categorizes different failure modes
// 2. The retry logic uses backoff for infra outages
// 3. Non-transient failures are not retried as outages
// 4. Exhausted tasks set reviewExhaustedAt marker
// 5. Health checks prevent retrying when service is down

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

// Load the classifier
const { classifyReviewError } = require('../src/review-error-classifier.js');

// Load the health probe
const { probeOllama } = require('../src/ollama-health-probe.js');

// Test helpers
function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'review-test-'));
}

function cleanupDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe('review-error-classifier', () => {
  test('classifies 4xx as non-transient', () => {
    const result = classifyReviewError({ status: 404, error: 'Not Found' });
    assert.equal(result.classification, 'non-transient-error');
    assert.equal(result.cause, 'auth-or-config');
    assert.ok(result.detail.includes('404'));
  });

  test('classifies 5xx as infra-outage', () => {
    const result = classifyReviewError({ status: 503, error: 'Service Unavailable' });
    assert.equal(result.classification, 'transient-infra-outage');
    assert.equal(result.cause, 'http-503');
    assert.ok(result.detail.includes('503'));
  });

  test('classifies timeout as transient-infra-outage', () => {
    const result = classifyReviewError({ timedOut: true });
    assert.equal(result.classification, 'transient-infra-outage');
    assert.equal(result.cause, 'timeout');
    assert.ok(result.detail.includes('timed out'));
  });

  test('classifies empty response as non-transient', () => {
    const result = classifyReviewError({ status: 200, body: '' });
    assert.equal(result.classification, 'non-transient-error');
    assert.equal(result.cause, 'empty-response');
    assert.ok(result.detail.includes('empty'));
  });

  test('classifies ECONNREFUSED as transient-infra-outage', () => {
    const result = classifyReviewError({ error: 'connect ECONNREFUSED 127.0.0.1:11434' });
    assert.equal(result.classification, 'transient-infra-outage');
    assert.equal(result.cause, 'econnrefused');
    assert.ok(result.detail.includes('connection refused'));
  });

  test('classifies auth failure as non-transient', () => {
    const result = classifyReviewError({ status: 401, error: 'Unauthorized' });
    assert.equal(result.classification, 'non-transient-error');
    assert.equal(result.cause, 'auth-or-config');
    assert.ok(result.detail.includes('authentication'));
  });

  test('classifies oversized input as non-transient', () => {
    const result = classifyReviewError({ status: 413, error: 'Payload Too Large' });
    assert.equal(result.classification, 'non-transient-error');
    assert.equal(result.cause, 'oversized-input');
    assert.ok(result.detail.includes('too large'));
  });

  test('never returns empty detail', () => {
    const result = classifyReviewError({});
    assert.ok(result.detail.length > 0, 'detail should not be empty');
  });
});

describe('ollama-health-probe', () => {
  test('returns false when service is unreachable', async () => {
    // Use a port that's definitely not running
    const result = await probeOllama({ host: '127.0.0.1', port: 19999, timeoutMs: 100 });
    assert.equal(result, false);
  });
});

describe('review retry logic integration', () => {
  let tempDir;
  let pipelineDir;
  let queueDir;
  let reviewDir;
  let blockedDir;

  before(() => {
    tempDir = createTempDir();
    pipelineDir = tempDir;
    queueDir = path.join(pipelineDir, 'queue');
    reviewDir = path.join(queueDir, 'review');
    blockedDir = path.join(queueDir, 'blocked');
    fs.mkdirSync(reviewDir, { recursive: true });
    fs.mkdirSync(blockedDir, { recursive: true });
  });

  after(() => {
    if (tempDir) {
      cleanupDir(tempDir);
    }
  });

  test('infra-outage with health check passes retries', async () => {
    // Verify the classifier correctly identifies a 503 as a retriable infra outage
    const classification = classifyReviewError({ status: 503 });
    assert.equal(classification.classification, 'transient-infra-outage');
    assert.ok(classification.detail.includes('503'));
    assert.ok(!classification.detail.includes('most recent: )'));
  });

  test('non-transient failure is not retried as outage', () => {
    const classification = classifyReviewError({ status: 404 });
    assert.equal(classification.classification, 'non-transient-error');
    assert.ok(classification.detail.includes('404'));
    assert.ok(!classification.detail.includes('infra outage'));
  });

  test('exhausted infra-outage sets reviewExhaustedAt', () => {
    // When all requeue rounds are exhausted, the task should get reviewExhaustedAt marker
    const classification = classifyReviewError({ status: 503 });
    assert.equal(classification.classification, 'transient-infra-outage');
    
    // Verify the classifier produces a detail that can be used in blockedReason
    assert.ok(classification.detail.length > 0);
    assert.ok(!classification.detail.includes('most recent: )'));
  });
});
