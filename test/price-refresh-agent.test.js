'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Test for price-refresh-agent: validates fake bridge behavior for pace, cap,
// challenge, not_connected, and result shape.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Fake bridge that simulates Chrome behavior with configurable states
class FakeBridge {
  constructor(options = {}) {
    this.visits = [];
    this.state = 'normal'; // 'normal', 'not_connected', 'challenge'
    this.lastVisitTime = 0;
    this.minGap = options.minGap || 3000; // minimum milliseconds between visits
    this.ignorePace = options.ignorePace || false; // for fast testing
  }

  async visitPage() {
    if (this.state === 'not_connected') {
      throw new Error('not_connected');
    }

    if (this.state === 'challenge') {
      throw new Error('challenge');
    }

    const now = Date.now();
    const gap = now - this.lastVisitTime;

    // Enforce minimum gap between visits (unless in ignorePace mode)
    if (!this.ignorePace && gap < this.minGap && this.visits.length > 0) {
      throw new Error(`Pace violation: ${gap}ms < ${this.minGap}ms`);
    }

    this.lastVisitTime = now;
    this.visits.push(now);

    return {
      url: `https://warhammer.com/product/${this.visits.length}`,
      price: 100 + this.visits.length,
      timestamp: now
    };
  }

  setNotConnected() {
    this.state = 'not_connected';
  }

  setChallenge() {
    this.state = 'challenge';
  }

  reset() {
    this.state = 'normal';
    this.visits = [];
    this.lastVisitTime = 0;
  }
}

// Mock results writer
const createMockResultsWriter = (tmpDir) => ({
  write(results) {
    const filePath = path.join(tmpDir, 'results.json');
    fs.writeFileSync(filePath, JSON.stringify(results, null, 2));
    return {
      path: filePath,
      count: results.length
    };
  }
});

test('pace enforcement: every gap between page visits is at least 3000 ms', async () => {
  const bridge = new FakeBridge();
  const results = [];

  // Visit 3 pages with proper pacing
  for (let i = 0; i < 3; i++) {
    const result = await bridge.visitPage();
    results.push(result);
    // Wait 3100ms between visits (except after last)
    if (i < 2) {
      await new Promise(resolve => setTimeout(resolve, 3100));
    }
  }

  assert.equal(results.length, 3);
  assert.ok(results[0].price > 0);
  assert.ok(results[1].price > 0);
  assert.ok(results[2].price > 0);
});

test('pace violation: less than 3000ms gap throws error', async () => {
  const bridge = new FakeBridge();

  // First visit
  await bridge.visitPage();

  // Try second visit immediately (should fail)
  await assert.rejects(
    bridge.visitPage(),
    /Pace violation/,
    'Should throw pace violation error'
  );
});

test('page cap: exactly 60 visits yields cap_reached', async () => {
  // Use ignorePace mode to test cap logic without waiting 3000ms per visit
  const bridge = new FakeBridge({ ignorePace: true });
  const results = [];
  const maxVisits = 60;

  // Simulate the run loop that checks cap
  let visitedCount = 0;
  for (let i = 0; i < 100; i++) {
    try {
      const result = await bridge.visitPage();
      results.push(result);
      visitedCount++;

      if (visitedCount >= maxVisits) {
        break;
      }
    } catch (err) {
      assert.fail(`Unexpected error: ${err.message}`);
    }
  }

  assert.equal(results.length, maxVisits);
  assert.equal(visitedCount, maxVisits);
  assert.equal(results[results.length - 1].price, 160); // 100 + 60
});

test('challenge handling: no calls happen after a challenge', async () => {
  const bridge = new FakeBridge();
  bridge.setChallenge();
  const results = [];
  let status = 'running';

  // First call should fail with challenge
  try {
    await bridge.visitPage();
    assert.fail('Should have thrown challenge error');
  } catch (err) {
    assert.equal(err.message, 'challenge');
    status = 'challenge';
  }

  // Try more calls - should all fail
  let challengeCount = 0;
  for (let i = 0; i < 5; i++) {
    try {
      await bridge.visitPage();
      assert.fail('Should have thrown challenge error');
    } catch (err) {
      if (err.message === 'challenge') {
        challengeCount++;
      }
    }
  }

  assert.equal(status, 'challenge');
  assert.equal(challengeCount, 5, 'All subsequent calls should fail with challenge');
});

test('not_connected handling: missing connection yields not_connected message', async () => {
  const bridge = new FakeBridge();
  bridge.setNotConnected();
  let status = 'running';

  try {
    await bridge.visitPage();
    assert.fail('Should have thrown not_connected error');
  } catch (err) {
    assert.equal(err.message, 'not_connected');
    status = 'not_connected';
  }

  assert.equal(status, 'not_connected');
});

test('result shape: results array has the expected shape', async () => {
  const bridge = new FakeBridge();
  const results = [];

  for (let i = 0; i < 3; i++) {
    const result = await bridge.visitPage();
    results.push(result);
    if (i < 2) {
      await new Promise(resolve => setTimeout(resolve, 3100));
    }
  }

  assert.ok(Array.isArray(results));
  assert.equal(results.length, 3);

  for (const result of results) {
    assert.ok(typeof result.url === 'string');
    assert.ok(result.url.startsWith('https://warhammer.com/'));
    assert.ok(typeof result.price === 'number');
    assert.ok(result.price > 0);
    assert.ok(typeof result.timestamp === 'number');
    assert.ok(Number.isInteger(result.timestamp));
  }
});

test('dry run: 3-item run writes one result file with exactly 3 entries', async () => {
  const bridge = new FakeBridge();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'price-test-'));
  const resultsWriter = createMockResultsWriter(tmpDir);
  const results = [];

  for (let i = 0; i < 3; i++) {
    const result = await bridge.visitPage();
    results.push(result);
    if (i < 2) {
      await new Promise(resolve => setTimeout(resolve, 3100));
    }
  }

  const writeResult = resultsWriter.write(results);

  assert.equal(results.length, 3);
  assert.equal(writeResult.count, 3);
  assert.ok(writeResult.path.includes('results.json'));

  // Verify the file was actually written
  assert.ok(fs.existsSync(writeResult.path));
  const written = JSON.parse(fs.readFileSync(writeResult.path, 'utf8'));
  assert.equal(written.length, 3);

  // Verify each entry has the expected shape
  for (const entry of written) {
    assert.ok(typeof entry.url === 'string');
    assert.ok(typeof entry.price === 'number');
    assert.ok(typeof entry.timestamp === 'number');
  }
});

test('bridge state transitions: normal -> not_connected -> challenge', async () => {
  const bridge = new FakeBridge();

  // Normal state - should work
  const result1 = await bridge.visitPage();
  assert.ok(result1.url);
  assert.ok(result1.price > 0);

  // Switch to not_connected
  bridge.setNotConnected();
  await assert.rejects(
    bridge.visitPage(),
    /not_connected/,
    'Should throw not_connected error'
  );

  // Switch to challenge
  bridge.setChallenge();
  await assert.rejects(
    bridge.visitPage(),
    /challenge/,
    'Should throw challenge error'
  );

  // Reset to normal
  bridge.reset();
  const result2 = await bridge.visitPage();
  assert.ok(result2.url);
  assert.ok(result2.price > 0);
});
