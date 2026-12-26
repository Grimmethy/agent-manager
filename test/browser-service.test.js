'use strict';

// Stub protocol (written before the code):
//  - The browser stub is a node:net client. It connects to 127.0.0.1 on
//    port + 1, the extension link port derived by startBrowserService.
//  - The service writes one NDJSON command per line, for example
//      {"type":"navigate","url":"https://a.example/1","commandId":"<uuid>"}
//  - The stub records every command it receives and writes one reply line:
//      {"commandId":"<same id>","ok":true}
//  Cases:
//    A. two jobs run in lease order: the second job's commands start only after the first job's
//    B. a navigate outside allowedUrls is refused with 400 and never reaches the stub
//    C. with no stub connected, exactly one 'waiting for the browser' alert; the job runs once after the stub connects
//    D. commands.jsonl holds every command and every refusal
// No timers: waits resolve on socket data, service callbacks, or HTTP responses.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startBrowserService } = require('../src/browser-service/service.js');

const ALLOWED = ['https://a.example'];

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function connectStub(port) {
  return new Promise((resolve, reject) => {
    const received = [];
    let waiters = [];
    let buf = '';
    const sock = net.createConnection({ host: '127.0.0.1', port: port + 1 });
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.trim() === '') continue;
        const cmd = JSON.parse(line);
        received.push(cmd);
        sock.write(JSON.stringify({ commandId: cmd.commandId, ok: true }) + '\n');
        waiters = waiters.filter((w) => {
          if (received.length < w.count) return true;
          w.resolve();
          return false;
        });
      }
    });
    const onConnectError = (err) => reject(err);
    sock.once('error', onConnectError);
    sock.once('connect', () => {
      sock.removeListener('error', onConnectError);
      sock.on('error', () => {}); // service-side close at teardown is expected
      resolve({
        received,
        waitFor: (count) => new Promise((res) => {
          if (received.length >= count) res();
          else waiters.push({ count, resolve: res });
        }),
        close: () => sock.destroy(),
      });
    });
  });
}

function postJob(port, job) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(job);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/jobs',
      method: 'POST',
      agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function makeJob(jobId, urls) {
  return {
    jobId,
    profile: 'default',
    allowedUrls: ALLOWED,
    mayPress: ['send'],
    steps: urls.map((url) => ({ type: 'navigate', url })),
  };
}

function readLog(logDir, jobId) {
  const file = path.join(logDir, jobId, 'commands.jsonl');
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

async function startFixture(t, { onOwnerAlert } = {}) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-service-test-'));
  const port = await freePort();
  const server = await startBrowserService({
    host: '127.0.0.1',
    port,
    logDir,
    allowedUrls: ALLOWED,
    mayPress: ['send'],
    onOwnerAlert: onOwnerAlert || (() => {}),
  });
  let stub = null;
  t.after(async () => {
    if (stub) stub.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(logDir, { recursive: true, force: true });
  });
  return {
    port,
    logDir,
    connect: async () => {
      stub = await connectStub(port);
      return stub;
    },
  };
}

test('two jobs run in lease order: the second starts only after the first releases', async (t) => {
  const f = await startFixture(t);
  const stub = await f.connect();
  const a1 = 'https://a.example/1';
  const a2 = 'https://a.example/2';
  const a3 = 'https://a.example/3';

  const p1 = postJob(f.port, makeJob('job-1', [a1, a2]));
  await stub.waitFor(1); // job-1 now holds the lease
  const p2 = postJob(f.port, makeJob('job-2', [a3]));
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.deepEqual(stub.received.map((c) => c.url), [a1, a2, a3]);
});

test('a navigate outside allowedUrls is refused and never reaches the stub', async (t) => {
  const f = await startFixture(t);
  const stub = await f.connect();

  const refused = await postJob(f.port, makeJob('job-blocked', ['https://blocked.example/x']));
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /not allowed/);

  const ok = await postJob(f.port, makeJob('job-ok', ['https://a.example/ok']));
  assert.equal(ok.status, 200);
  assert.deepEqual(stub.received.map((c) => c.url), ['https://a.example/ok']);
});

test('with no stub connected: exactly one waiting alert, then the job runs once', async (t) => {
  const alerts = [];
  let markAlerted;
  const alerted = new Promise((resolve) => { markAlerted = resolve; });
  const f = await startFixture(t, {
    onOwnerAlert: (alert) => {
      alerts.push(alert);
      markAlerted();
    },
  });

  const pending = postJob(f.port, makeJob('job-wait', ['https://a.example/w1']));
  await alerted;
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].title, 'waiting for the browser');
  assert.equal(alerts[0].level, 'urgent');

  const stub = await f.connect();
  const res = await pending;
  assert.equal(res.status, 200);
  assert.equal(res.body.results.length, 1);
  assert.deepEqual(stub.received.map((c) => c.url), ['https://a.example/w1']);
  assert.equal(alerts.length, 1);
});

test('commands.jsonl holds every command and every refusal', async (t) => {
  const f = await startFixture(t);
  const stub = await f.connect();

  const refused = await postJob(f.port, makeJob('job-mixed', ['https://a.example/m1', 'https://blocked.example/m2']));
  assert.equal(refused.status, 400);
  const ran = await postJob(f.port, makeJob('job-run', ['https://a.example/r1', 'https://a.example/r2']));
  assert.equal(ran.status, 200);

  const mixed = readLog(f.logDir, 'job-mixed');
  assert.deepEqual(mixed.map((e) => e.type), ['refusal']);
  assert.equal(mixed[0].step.url, 'https://blocked.example/m2');

  const run = readLog(f.logDir, 'job-run');
  const commandUrls = run.filter((e) => e.type === 'command').map((e) => e.step.url);
  const resultCount = run.filter((e) => e.type === 'result').length;
  assert.deepEqual(commandUrls, ['https://a.example/r1', 'https://a.example/r2']);
  assert.equal(resultCount, 2);
  assert.deepEqual(stub.received.map((c) => c.url), commandUrls);
});
