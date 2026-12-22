'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Tests for src/ollama-proxy.js with a stub upstream on an ephemeral port. Nothing here talks to Ollama.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProxy, modelOf, classOf, labelOf, AUDIT_FILE } = require('./ollama-proxy.js');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function harness(t, handler) {
  const upstream = http.createServer(handler);
  const upPort = await listen(upstream);
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ollama-proxy-'));
  const proxy = createProxy({ upstream: `http://127.0.0.1:${upPort}`, instancesDir: dir, mode: 'observe' });
  const port = await listen(proxy);
  let closed = false;
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    proxy.closeAllConnections(); upstream.closeAllConnections();
    return new Promise((r) => { proxy.close(() => upstream.close(() => { fs.rmSync(dir, { recursive: true, force: true }); r(); })); });
  };
  t.after(close); // runs even when an assertion fails, so a failing test never leaves servers keeping the run alive
  return { port, dir, close, upstream };
}

function auditRows(dir) {
  const file = path.join(dir, AUDIT_FILE);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

function waitFor(fn) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    (function poll() { // test-only wait for an async side effect
      if (fn()) return resolve();
      if (Date.now() - started > 3000) return reject(new Error('timed out'));
      setImmediate(poll);
    })();
  });
}

test('a streamed NDJSON response arrives chunk by chunk, before the upstream has finished', { timeout: 5000 }, async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = await harness(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write('{"message":{"content":"a"},"done":false}\n');
    gate.then(() => res.end('{"done":true}\n'));
  });
  const first = await new Promise((resolve, reject) => {
    const r = http.request({ port: h.port, method: 'POST', path: '/api/chat' }, (res) => {
      res.once('data', (c) => { resolve(c.toString()); res.on('data', () => {}); res.on('end', () => {}); });
    });
    r.on('error', reject);
    r.end(JSON.stringify({ model: 'm', messages: [] }));
  });
  assert.match(first, /"content":"a"/);
  release();
  await waitFor(() => auditRows(h.dir).length === 1);
  await h.close();
});

test('a client abort reaches the upstream', { timeout: 5000 }, async (t) => {
  let upstreamClosed = false;
  const h = await harness(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write('{"done":false}\n');
    req.on('close', () => { upstreamClosed = true; });
    res.on('close', () => { upstreamClosed = true; });
  });
  await new Promise((resolve) => {
    const r = http.request({ port: h.port, method: 'POST', path: '/api/generate' }, (res) => {
      res.once('data', () => { r.destroy(); resolve(); });
    });
    r.end(JSON.stringify({ model: 'm', prompt: 'p' }));
  });
  await waitFor(() => upstreamClosed);
  await waitFor(() => auditRows(h.dir).some((row) => row.status === 499));
  await h.close();
});

test('a POST body arrives byte-identical and the audit line has the right fields', { timeout: 5000 }, async (t) => {
  let received = null;
  let receivedClass = null;
  const h = await harness(t, (req, res) => {
    const chunks = [];
    receivedClass = req.headers['x-arbiter-class'];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { received = Buffer.concat(chunks); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  });
  const body = Buffer.from('{"model":"ornith:35b","messages":[{"role":"user","content":"héllo"}],  "stream":false}');
  const out = await new Promise((resolve) => {
    const r = http.request({ port: h.port, method: 'POST', path: '/api/chat', headers: { 'x-arbiter-class': 'lane' } }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve({ status: res.statusCode, s }));
    });
    r.end(body);
  });
  assert.strictEqual(out.status, 200);
  assert.ok(received.equals(body), 'body is byte-identical');
  assert.strictEqual(receivedClass, 'lane');
  await waitFor(() => auditRows(h.dir).length === 1);
  const row = auditRows(h.dir)[0];
  const base = ['badTicket', 'bytes', 'class', 'holdMs', 'model', 'path', 'status', 'ts', 'waitMs'];
  const peerKeys = row.peerPid === null ? ['peerPid', 'resolveError'] : ['parentCmd', 'peerCmd', 'peerPid'];
  assert.deepStrictEqual(Object.keys(row).sort(), [...base, ...peerKeys].sort());
  assert.strictEqual(row.peerPid, process.pid, 'the calling process is this test process');
  assert.match(row.peerCmd, /node/);
  assert.strictEqual(row.path, '/api/chat');
  assert.strictEqual(row.model, 'ornith:35b');
  assert.strictEqual(row.class, 'lane');
  assert.strictEqual(row.status, 200);
  assert.strictEqual(row.waitMs, 0);
  assert.strictEqual(row.bytes, Buffer.byteLength('{"ok":true}'));
  assert.ok(row.holdMs >= 0);
  await h.close();
});

test('a 5xx from the upstream passes through unchanged, and an unlabelled caller is logged as unlabelled', { timeout: 5000 }, async (t) => {
  const h = await harness(t, (req, res) => { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":"busy"}'); });
  const out = await new Promise((resolve) => {
    http.get({ port: h.port, path: '/api/tags' }, (res) => { let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve({ status: res.statusCode, s })); });
  });
  assert.strictEqual(out.status, 503);
  assert.strictEqual(out.s, '{"error":"busy"}');
  await waitFor(() => auditRows(h.dir).length === 1);
  assert.strictEqual(auditRows(h.dir)[0].class, 'unlabelled');
  assert.strictEqual(auditRows(h.dir)[0].model, null);
  await h.close();
});

test('helpers: model from a copy of the body, class from the header', () => {
  assert.strictEqual(modelOf(Buffer.from('{"model":"x"}')), 'x');
  assert.strictEqual(modelOf(Buffer.from('not json')), null);
  assert.strictEqual(modelOf(Buffer.alloc(0)), null);
  assert.strictEqual(classOf({}), 'unlabelled');
  assert.strictEqual(classOf({ 'x-arbiter-class': ' review ' }), 'review');
});

test('a failed peer lookup still writes the audit line, with peerPid null and resolveError', { timeout: 5000 }, async (t) => {
  const upstream = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
  const upPort = await listen(upstream);
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ollama-proxy-'));
  const proxy = createProxy({ upstream: `http://127.0.0.1:${upPort}`, instancesDir: dir, mode: 'observe' },
    { peerResolver: async () => ({ peerPid: null, resolveError: 'no-socket-row' }) });
  const port = await listen(proxy);
  t.after(() => { proxy.closeAllConnections(); upstream.closeAllConnections(); proxy.close(); upstream.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => {
    http.get({ port, path: '/api/tags' }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
  });
  await waitFor(() => auditRows(dir).length === 1);
  const row = auditRows(dir)[0];
  assert.strictEqual(row.peerPid, null);
  assert.strictEqual(row.resolveError, 'no-socket-row');
  assert.ok(!('peerCmd' in row));
});

function writeTicket(dir, id, body) {
  const d = path.join(dir, '.gpu-tickets');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, id + '.json'), typeof body === 'string' ? body : JSON.stringify(body));
}

test('labelOf: a live same-class ticket is pipeline; other tickets are unlabelled and flagged; no header is unlabelled and not flagged', () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ollama-proxy-'));
  try {
    writeTicket(dir, '1-1.live', { pid: process.pid, cls: 'review' });
    writeTicket(dir, '1-2.dead', { pid: 2147483646, cls: 'review' });
    writeTicket(dir, '1-3.junk', '{not json');
    const L = (h) => labelOf({ headers: h }, { instancesDir: dir });
    assert.deepStrictEqual(L({ 'x-arbiter-ticket': '1-1.live', 'x-arbiter-class': 'review' }), { class: 'pipeline', badTicket: false });
    assert.deepStrictEqual(L({ 'x-arbiter-ticket': '1-1.live', 'x-arbiter-class': 'draft' }), { class: 'unlabelled', badTicket: true });
    assert.deepStrictEqual(L({ 'x-arbiter-ticket': '1-2.dead', 'x-arbiter-class': 'review' }), { class: 'unlabelled', badTicket: true });
    assert.deepStrictEqual(L({ 'x-arbiter-ticket': '1-4.missing', 'x-arbiter-class': 'review' }), { class: 'unlabelled', badTicket: true });
    assert.deepStrictEqual(L({ 'x-arbiter-ticket': '1-3.junk', 'x-arbiter-class': 'review' }), { class: 'unlabelled', badTicket: true });
    for (const id of ['../x', 'a/b', '..', 'a\\b']) {
      assert.deepStrictEqual(L({ 'x-arbiter-ticket': id, 'x-arbiter-class': 'review' }), { class: 'unlabelled', badTicket: true }, id);
    }
    assert.deepStrictEqual(L({ 'x-arbiter-class': 'review' }), { class: 'unlabelled', badTicket: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a live ticket is audited as pipeline; a bad ticket is audited unlabelled and flagged, and its body is forwarded unchanged', { timeout: 5000 }, async (t) => {
  let received = null;
  const h = await harness(t, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { received = Buffer.concat(chunks); res.writeHead(200); res.end('ok'); });
  });
  writeTicket(h.dir, '1-9.live', { pid: process.pid, cls: 'review' });
  const body = Buffer.from('{"model":"m","messages":[]}');
  const send = (ticket) => new Promise((resolve, reject) => {
    const r = http.request({ port: h.port, method: 'POST', path: '/api/chat', headers: { 'x-arbiter-class': 'review', 'x-arbiter-ticket': ticket } }, (res) => { res.resume(); res.on('end', resolve); });
    r.on('error', reject);
    r.end(body);
  });
  await send('1-9.live');
  await send('../x');
  await waitFor(() => auditRows(h.dir).length === 2);
  const [live, bad] = auditRows(h.dir);
  assert.strictEqual(live.class, 'pipeline');
  assert.strictEqual(live.badTicket, false);
  assert.strictEqual(bad.class, 'unlabelled');
  assert.strictEqual(bad.badTicket, true);
  assert.ok(received.equals(body), 'body is byte-identical');
  await h.close();
});
