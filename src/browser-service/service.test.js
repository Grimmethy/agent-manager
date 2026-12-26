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

function jobWithSteps(jobId, steps, mayPress = []) {
  return {
    jobId,
    profile: 'default',
    allowedUrls: ['https://allowed.example'],
    mayPress,
    steps,
  };
}

// Resolves null when no response arrives, so a removed refusal fails the test instead of hanging.
function postOrNone(port, body) {
  return Promise.race([
    post(port, body).catch(() => null),
    new Promise((r) => setTimeout(() => r(null), 1500)),
  ]);
}

async function withService(port, mayPress, fn) {
  const logDir = await mkdtemp(path.join(os.tmpdir(), 'bs-test-'));
  const server = await startBrowserService({ port, logDir, allowedUrls: ['https://allowed.example'], mayPress });
  try {
    await fn();
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test('navigate URL with userinfo is refused before submit', async () => {
  const logDir = await mkdtemp(path.join(os.tmpdir(), 'bs-test-'));
  const port = 39110;
  const server = await startBrowserService({ port, logDir, allowedUrls: ['https://allowed.example'], mayPress: [] });
  try {
    const res = await postOrNone(port, jobWith('job-creds', 'https://user:pass@allowed.example/'));
    assert.ok(res, 'job was not refused');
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

test('navigate to an origin outside allowedUrls is refused with 400', async () => {
  await withService(39130, [], async () => {
    const res = await postOrNone(39130, jobWith('job-origin', 'https://evil.example/'));
    assert.ok(res, 'job was not refused');
    assert.equal(res.status, 400);
    assert.match(res.text, /navigate to https:\/\/evil\.example\/ not allowed/);
    assert.doesNotMatch(res.text, /URL credentials/);
  });
});

test('press kind not in mayPress is refused with 400', async () => {
  await withService(39140, [], async () => {
    const res = await postOrNone(39140, jobWithSteps('job-press', [{ type: 'press', kind: 'submit' }], []));
    assert.ok(res, 'job was not refused');
    assert.equal(res.status, 400);
    assert.match(res.text, /press kind submit not allowed/);
  });
});

test('press kind in mayPress passes validation', async () => {
  await withService(39150, ['submit'], async () => {
    // Valid job waits for the extension, so no 400 arrives within the window.
    const pending = post(39150, jobWithSteps('job-press-ok', [{ type: 'press', kind: 'submit' }], ['submit'])).catch(() => null);
    const early = await Promise.race([pending, new Promise((r) => setTimeout(() => r('none'), 300))]);
    assert.ok(early === 'none' || early === null || early.status !== 400, `unexpected refusal: ${early && early.text}`);
  });
});

test('navigate step without a url is refused with its own message', async () => {
  await withService(39160, [], async () => {
    const res = await postOrNone(39160, jobWithSteps('job-no-url', [{ type: 'navigate' }]));
    assert.ok(res, 'job was not refused');
    assert.equal(res.status, 400);
    assert.match(res.text, /navigate step missing url/);
    assert.doesNotMatch(res.text, /invalid navigate url/);
  });
});

test('navigate step with an unparseable url is refused with its own message', async () => {
  await withService(39170, [], async () => {
    const res = await postOrNone(39170, jobWith('job-bad-url', 'not a url'));
    assert.ok(res, 'job was not refused');
    assert.equal(res.status, 400);
    assert.match(res.text, /invalid navigate url: not a url/);
    assert.doesNotMatch(res.text, /missing url/);
  });
});
