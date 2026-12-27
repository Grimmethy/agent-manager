'use strict';

// call() must surface the hard failures that preceded a successful response on the
// returned result (priorHardFailures), so the first attempt's error is not lost.
// Run: node --test src/local-client-prior-failures.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

function withServer(handler, fn) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/ps') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: process.env.LOCAL_MODEL }] }));
        return;
      }
      handler(req, res);
    });
    server.listen(0, '127.0.0.1', async () => {
      const { port } = server.address();
      try {
        await fn(`http://127.0.0.1:${port}`);
        resolve();
      } catch (e) {
        reject(e);
      } finally {
        server.close();
      }
    });
  });
}

function freshLocalClient(baseUrl) {
  process.env.OLLAMA_URL = baseUrl;
  process.env.LOCAL_MODEL = 'test-model';
  process.env.ORNITH_TIMEOUT_MS = '5000';
  process.env.AGENT_MANAGER_REPO_ROOT = '';
  delete require.cache[require.resolve('./local-client.js')];
  return require('./local-client.js');
}

const GOOD_TEXT = 'Here is a complete and well-formed answer with enough distinct words to pass the degenerate-output checks cleanly.';

test('call() returns the first hard failure on priorHardFailures when a retry succeeds', async () => {
  let n = 0;
  await withServer((req, res) => {
    n += 1;
    if (n === 1) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('boom');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ response: GOOD_TEXT, done: true, done_reason: 'stop', eval_count: 30, prompt_eval_count: 10 }));
  }, async (baseUrl) => {
    const local = freshLocalClient(baseUrl);
    const result = await local.call({ stage: 'test', taskId: null, source: 'test', allowSideFindings: false }, 2);
    assert.equal(result.degenerate, null);
    assert.ok(Array.isArray(result.priorHardFailures), 'priorHardFailures must be an array');
    assert.equal(result.priorHardFailures.length, 1);
    assert.equal(result.priorHardFailures[0].attempt, 1);
    assert.equal(result.priorHardFailures[0].statusCode, 500);
    assert.match(result.priorHardFailures[0].message, /500|HTTP|boom/i);
  });
});

test('call() with no hard failures returns an empty priorHardFailures', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ response: GOOD_TEXT, done: true, done_reason: 'stop', eval_count: 30, prompt_eval_count: 10 }));
  }, async (baseUrl) => {
    const local = freshLocalClient(baseUrl);
    const result = await local.call({ stage: 'test', taskId: null, source: 'test', allowSideFindings: false }, 2);
    assert.deepEqual(result.priorHardFailures, []);
  });
});
