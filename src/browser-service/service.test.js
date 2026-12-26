'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { mkdtemp } = require('node:fs/promises');
const { startBrowserService } = require('./service.js');

function post(port, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/jobs',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

function jobWith(jobId, url) {
  return {
    jobId,
    profile: 'default',
    allowedUrls: ['https://allowed.example'],
    mayPress: [],
    steps: [{ type: 'navigate', url }],
  };
}

test('navigate URL with userinfo is refused before submit', async () => {
  const logDir = await mkdtemp(path.join(os.tmpdir(), 'bs-test-'));
  const port = 39110;
  const server = await startBrowserService({ port, logDir, allowedUrls: ['https://allowed.example'], mayPress: [] });
  try {
    const res = await post(port, jobWith('job-creds', 'https://user:pass@allowed.example/'));
    assert.equal(res.status, 400);
    assert.match(res.text, /URL credentials/);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('navigate URL without userinfo passes validation', async () => {
  const logDir = await mkdtemp(path.join(os.tmpdir(), 'bs-test-'));
  const port = 39120;
  const server = await startBrowserService({ port, logDir, allowedUrls: ['https://allowed.example'], mayPress: [] });
  try {
    // A valid job is queued and waits for the extension, so no response arrives in this window.
    // A validation refusal would answer 400 immediately; the absence of a 400 shows it passed.
    const pending = post(port, jobWith('job-ok', 'https://allowed.example/')).catch(() => null);
    const early = await Promise.race([pending, new Promise((r) => setTimeout(() => r('none'), 300))]);
    assert.ok(early === 'none' || early === null || early.status !== 400, `unexpected refusal: ${early && early.text}`);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
