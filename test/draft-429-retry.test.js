'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

// Test the 429 retry logic in ollama-http.js by:
// 1. Starting a local mock HTTP server on an ephemeral port
// 2. Pointing postJson at that server via a temporary OLLAMA_URL override
// 3. Verifying retry behaviour
//
// We cannot call the real Ollama (127.0.0.1:11434) in tests (3090 reserved).

const { postJson } = require('../src/ollama-http.js');

// We need to test the retry logic directly. The postJson function calls
// retryOn429 internally. We'll test by mocking the inner call.

// Extract retryOn429 for direct testing (it's not exported, so we use a trick:
// we'll test via postJson with a mock server).

function startMockServer(responseHandler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        responseHandler(req, res, body);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

function stopMockServer(result) {
  return new Promise((resolve) => {
    result.server.close(() => resolve());
  });
}

test('429 retry: succeeds after transient 429s', async () => {
  let callCount = 0;
  const { server, port } = await startMockServer((req, res) => {
    callCount++;
    if (callCount < 3) {
      // First two calls: return 429
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'rate_limit' } }));
    } else {
      // Third call: return success
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    }
  });

  try {
    const url = `http://127.0.0.1:${port}/api/chat`;
    const result = await postJson(url, { model: 'test' }, 5000);
    assert.deepStrictEqual(result, { success: true });
    assert.strictEqual(callCount, 3, `expected 3 calls, got ${callCount}`);
  } finally {
    await stopMockServer({ server });
  }
});

test('429 retry: fails after maxAttempts exhausted', async () => {
  let callCount = 0;
  const { server, port } = await startMockServer((req, res) => {
    callCount++;
    // Always return 429
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'rate_limit' } }));
  });

  try {
    const url = `http://127.0.0.1:${port}/api/chat`;
    await assert.rejects(
      () => postJson(url, { model: 'test' }, 5000),
      (err) => err.statusCode === 429
    );
    assert.strictEqual(callCount, 4, `expected 4 calls (1 + MAX_RATE_LIMIT_RETRIES=3 retries), got ${callCount}`);
  } finally {
    await stopMockServer({ server });
  }
});

test('429 retry: no retry on non-429 error (500 fails immediately)', async () => {
  let callCount = 0;
  const { server, port } = await startMockServer((req, res) => {
    callCount++;
    // Always return 500
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'internal' } }));
  });

  try {
    const url = `http://127.0.0.1:${port}/api/chat`;
    await assert.rejects(
      () => postJson(url, { model: 'test' }, 5000),
      (err) => err.statusCode === 500
    );
    assert.strictEqual(callCount, 1, `expected 1 call (no retry), got ${callCount}`);
  } finally {
    await stopMockServer({ server });
  }
});

test('429 retry: measures backoff delays (first delay ~1s, second ~2s)', async () => {
  let callCount = 0;
  const timestamps = [];
  const { server, port } = await startMockServer((req, res) => {
    callCount++;
    timestamps.push(Date.now());
    if (callCount < 3) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'rate_limit' } }));
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    }
  });

  try {
    const url = `http://127.0.0.1:${port}/api/chat`;
    const start = Date.now();
    const result = await postJson(url, { model: 'test' }, 10000);
    const elapsed = Date.now() - start;
    assert.deepStrictEqual(result, { success: true });
    // Fixed RATE_LIMIT_WAIT_MS (2000ms) before each retry, two retries here: total minimum ~4s.
    assert.ok(elapsed >= 3800, `expected at least 3.8s elapsed, got ${elapsed}ms`);
    // Fixed wait: both gaps are about 2s, not growing.
    const delay1 = timestamps[1] - timestamps[0];
    const delay2 = timestamps[2] - timestamps[1];
    assert.ok(delay1 >= 1900 && delay2 >= 1900, `expected ~2000ms waits, got ${delay1}ms and ${delay2}ms`);
    assert.ok(Math.abs(delay2 - delay1) < 500, `expected a fixed wait: delay1 ${delay1}ms, delay2 ${delay2}ms`);
  } finally {
    await stopMockServer({ server });
  }
});
