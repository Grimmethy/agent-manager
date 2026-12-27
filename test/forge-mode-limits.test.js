'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { realIo, on, markerPath, SHORT_LIMIT_MS, ACQUIRE_LIMIT_MS } = require('../src/forge-mode.js');

// Stand-in PromptForge on 127.0.0.1 with an ephemeral port. The handler decides how each request is answered.
function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function closeServer(server) {
  server.closeAllConnections();
  server.close();
}

// Temp HOME (for the marker) and temp /proc (for the readings), with plenty of memory and low I/O pressure.
function tmpEnv(pfUrl) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mode-limits-'));
  const proc = path.join(home, 'proc');
  fs.mkdirSync(path.join(proc, 'pressure'), { recursive: true });
  fs.writeFileSync(path.join(proc, 'meminfo'), 'MemAvailable: 20000000 kB\n');
  fs.writeFileSync(path.join(proc, 'pressure', 'io'), 'some avg10=1.00 avg60=0.00 avg300=0.00 total=0\n');
  return { HOME: home, FORGE_MODE_PROC: proc, FORGE_MODE_PF_URL: pfUrl };
}

test('an acquire answering after 500 ms ends with status 200 inside the acquire limit', async (t) => {
  const server = await startServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"active":true}');
    }, 500);
  });
  t.after(() => closeServer(server));
  const io = realIo({ FORGE_MODE_PF_URL: `http://127.0.0.1:${server.address().port}` }, { short: 200, acquire: 2000 });
  const r = await io.pf('POST', '/api/gpu/acquire', { owner: 'forge-mode' }, io.limits.acquire);
  assert.strictEqual(r.status, 200);
});

test('a GPU status request that never answers ends with timeout at the short limit', async (t) => {
  const server = await startServer(() => { /* never answers */ });
  t.after(() => closeServer(server));
  const io = realIo({ FORGE_MODE_PF_URL: `http://127.0.0.1:${server.address().port}` }, { short: 200, acquire: 2000 });
  const t0 = Date.now();
  const r = await io.pf('GET', '/api/gpu/status');
  const elapsed = Date.now() - t0;
  assert.deepStrictEqual(r, { status: 0, error: 'timeout' });
  assert.ok(elapsed < 2000, `timed out after ${elapsed} ms, expected the 200 ms short limit`);
});

test('an acquire that never answers ends with GPU session refused and the marker removed', async (t) => {
  const server = await startServer(() => { /* never answers */ });
  t.after(() => closeServer(server));
  const env = tmpEnv(`http://127.0.0.1:${server.address().port}`);
  const lines = [];
  const io = realIo(env, { short: 200, acquire: 2000 });
  io.log = (l) => lines.push(l);
  io.modelsMB = async () => 0;
  const code = await on({ vm: 'keep' }, io);
  assert.strictEqual(code, 1);
  assert.ok(lines.some((l) => l.includes('GPU session refused')), `no refusal line in: ${lines.join(' | ')}`);
  assert.strictEqual(fs.existsSync(markerPath(env)), false, 'marker file should be removed');
});

test('the default limits: acquire above 900 s, short 60 s', () => {
  assert.ok(ACQUIRE_LIMIT_MS > 900000, `ACQUIRE_LIMIT_MS is ${ACQUIRE_LIMIT_MS}`);
  assert.strictEqual(SHORT_LIMIT_MS, 60000);
  const io = realIo({});
  assert.deepStrictEqual(io.limits, { short: SHORT_LIMIT_MS, acquire: ACQUIRE_LIMIT_MS });
});
