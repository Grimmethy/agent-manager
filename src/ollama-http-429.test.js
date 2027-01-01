'use strict';
// Tests for the HTTP 429 handling in ollama-http.js: rate-limit retry, plan-limit single attempt,
// and the attempt cap. Uses a local fake server (no real Ollama) and the real postJson.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { postJson, classify429 } = require('./ollama-http.js');

test('classify429: wording that only contains the word limit is rate-limit, not plan-limit', () => {
  assert.equal(classify429(new Error('Ollama HTTP 429: rate limit exceeded')), 'rate-limit');
  assert.equal(classify429(new Error('Ollama HTTP 429: limit reached for minute')), 'rate-limit');
});

test('classify429: plan-limit body -> plan-limit, any other 429 body -> rate-limit', () => {
  assert.equal(classify429(new Error('Ollama HTTP 429: You have reached your plan limit')), 'plan-limit');
  assert.equal(classify429(new Error('Ollama HTTP 429: Plan Limit exceeded')), 'plan-limit');
  assert.equal(classify429(new Error('Ollama HTTP 429: too many requests')), 'rate-limit');
  assert.equal(classify429(new Error('Ollama HTTP 429: slow down')), 'rate-limit');
  assert.equal(classify429(null), 'rate-limit');
});

function fakeServer(responder) {
  const hits = { n: 0 };
  const server = http.createServer((req, res) => {
    hits.n++;
    const attempt = hits.n;
    req.resume();
    req.on('end', () => responder(attempt, res));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server,
    hits,
    url: `http://127.0.0.1:${server.address().port}/api/generate`,
  })));
}

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'text/plain' });
  res.end(body);
}

test('429 rate-limit retry waits the fixed wait (2000 ms) before the retry, not zero', async () => {
  const stamps = [];
  const { server, url } = await fakeServer((n, res) => {
    stamps.push(Date.now());
    if (n === 1) reply(res, 429, 'slow down');
    else reply(res, 200, JSON.stringify({ response: 'ok' }));
  });
  try {
    await postJson(url, { model: 'm' }, 5000);
    assert.equal(stamps.length, 2);
    const gap = stamps[1] - stamps[0];
    assert.ok(gap >= 1900, `retry came ${gap} ms after the 429; the fixed wait is 2000 ms`);
  } finally {
    server.close();
  }
});

test('429 rate-limit then 200: postJson succeeds after exactly one retry', async () => {
  const { server, hits, url } = await fakeServer((n, res) => {
    if (n === 1) reply(res, 429, 'too many requests');
    else reply(res, 200, JSON.stringify({ response: 'ok' }));
  });
  try {
    const result = await postJson(url, { model: 'm' }, 5000);
    assert.equal(hits.n, 2);
    assert.equal(result.response, 'ok');
  } finally {
    server.close();
  }
});

test('429 plan-limit: exactly one request, rejected with class plan-limit', async () => {
  const { server, hits, url } = await fakeServer((n, res) => reply(res, 429, 'you have reached your plan limit'));
  try {
    await assert.rejects(postJson(url, { model: 'm' }, 5000), (e) => {
      assert.equal(e.statusCode, 429);
      assert.equal(e.rateLimitClass, 'plan-limit');
      return true;
    });
    assert.equal(hits.n, 1);
  } finally {
    server.close();
  }
});

test('429 rate-limit on every attempt: stops at the attempt cap, class rate-limit, wait under 300000 ms', async () => {
  const { server, hits, url } = await fakeServer((n, res) => reply(res, 429, 'slow down'));
  try {
    const started = Date.now();
    await assert.rejects(postJson(url, { model: 'm' }, 5000), (e) => {
      assert.equal(e.statusCode, 429);
      assert.equal(e.rateLimitClass, 'rate-limit');
      return true;
    });
    const elapsed = Date.now() - started;
    assert.equal(hits.n, 4); // 1 request + 3 retries
    assert.ok(elapsed < 300000, `elapsed ${elapsed} ms exceeds 300000 ms`);
  } finally {
    server.close();
  }
});
