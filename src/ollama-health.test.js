'use strict';
require('./test-tmp-cleanup');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { checkOllamaReachable, isProxyUrl } = require('./ollama-health.js');

// Helper to create a mock HTTP server that simulates an Ollama endpoint or proxy.
function createMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

test('checkOllamaReachable resolves when the endpoint answers 200', async () => {
  const { server, port } = await createMockServer((req, res) => {
    res.writeHead(200);
    res.end('Ollama is running');
  });
  try {
    const result = await checkOllamaReachable(`http://127.0.0.1:${port}`);
    assert.equal(result.ok, true);
  } finally {
    server.close();
  }
});

test('checkOllamaReachable rejects when the endpoint answers non-200', async () => {
  const { server, port } = await createMockServer((req, res) => {
    res.writeHead(503);
    res.end('unavailable');
  });
  try {
    await assert.rejects(
      checkOllamaReachable(`http://127.0.0.1:${port}`),
      (err) => err.code === 'OLLAMA_HTTP_ERROR'
    );
  } finally {
    server.close();
  }
});

test('checkOllamaReachable rejects when the proxy is in front and the upstream is down', async () => {
  // Simulate a proxy that returns 502 because the upstream is down.
  // Bind to the proxy port (11436) so isProxyUrl detects it.
  const server = http.createServer((req, res) => {
    if (req.url === '/__proxy/upstream-health') {
      res.writeHead(502);
      res.end(JSON.stringify({ reachable: false, error: 'upstream failed' }));
    } else {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise((resolve) => server.listen(11436, '127.0.0.1', resolve));
  try {
    await assert.rejects(
      checkOllamaReachable('http://127.0.0.1:11436'),
      (err) => err.code === 'OLLAMA_CONNECTION_ERROR'
    );
  } finally {
    server.close();
  }
});

test('checkOllamaReachable continues with direct probe when proxy probe is not-applicable', async () => {
  // A non-proxy URL should still work with the normal path.
  const { server, port } = await createMockServer((req, res) => {
    res.writeHead(200);
    res.end('Ollama is running');
  });
  try {
    const result = await checkOllamaReachable(`http://127.0.0.1:${port}`);
    assert.equal(result.ok, true);
  } finally {
    server.close();
  }
});

test('isProxyUrl detects proxy URLs by port', () => {
  assert.equal(isProxyUrl('http://127.0.0.1:11436'), true);
  assert.equal(isProxyUrl('http://127.0.0.1:11434'), false);
  assert.equal(isProxyUrl('http://localhost:11436'), true);
  assert.equal(isProxyUrl('not-a-url'), false);
});
