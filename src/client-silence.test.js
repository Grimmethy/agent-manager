'use strict';

// The client silence setting: its name, its default, and what it does on a real socket (a local stub server, no model, no Ollama).
// Run: node --test src/client-silence.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { DEFAULT_SILENCE_MS, resolveSilenceMs, silenceOverrideMs } = require('./client-silence.js');
const { postJson, postJsonStream, OLLAMA_ERROR_CODES } = require('./ollama-http.js');

test('default silence time is the 240 s the clients ran with before the setting existed', () => {
  assert.equal(DEFAULT_SILENCE_MS, 240000);
  assert.equal(resolveSilenceMs({}), 240000);
  assert.equal(resolveSilenceMs({}, 900000), 900000);
  assert.equal(silenceOverrideMs({}), null);
});

test('AGENT_MANAGER_CLIENT_SILENCE_MS sets it, ahead of the older names', () => {
  assert.equal(resolveSilenceMs({ AGENT_MANAGER_CLIENT_SILENCE_MS: '1500' }), 1500);
  assert.equal(resolveSilenceMs({ AGENT_MANAGER_CLIENT_SILENCE_MS: '1500', LOCAL_TIMEOUT_MS: '9' }), 1500);
  assert.equal(resolveSilenceMs({ LOCAL_TIMEOUT_MS: '700' }), 700);
  assert.equal(resolveSilenceMs({ ORNITH_TIMEOUT_MS: '800' }), 800);
  assert.equal(resolveSilenceMs({ AGENT_MANAGER_CLIENT_SILENCE_MS: 'abc' }), 240000);
  assert.equal(silenceOverrideMs({ AGENT_MANAGER_CLIENT_SILENCE_MS: '1500' }), 1500);
});

test('the clients read the setting (child process, nothing is called)', () => {
  const root = path.join(__dirname, '..');
  const run = (env, code) => execFileSync(process.execPath, ['-e', code], { cwd: root, env: Object.assign({ PATH: process.env.PATH }, env), encoding: 'utf8' }).trim();
  const tool = "console.log(require('./src/local-tool-client.js').REQUEST_TIMEOUT_MS)";
  const local = "console.log(require('./src/local-client.js').resolveRequestTimeoutMs({ promptTokens: 10, numPredict: 10 }))";
  assert.equal(run({ AGENT_MANAGER_CLIENT_SILENCE_MS: '1234' }, tool), '1234');
  assert.equal(run({ AGENT_MANAGER_CLIENT_SILENCE_MS: '1234' }, local), '1234');
  assert.equal(run({}, tool), '240000');
});

function trickleServer(chunks, gapMs, firstGapMs = gapMs) {
  return http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    let n = 0;
    const next = () => {
      if (n++ < chunks) { res.write('{"x":1}\n'); setTimeout(next, gapMs); } else res.end('{"done":true}\n');
    };
    setTimeout(next, firstGapMs);
  });
}
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}/api/chat`)));

test('a client that keeps streaming past the silence time is not cut', async () => {
  const s = trickleServer(8, 100); // about 900 ms in all, no gap over 100 ms
  const url = await listen(s);
  try {
    const lines = [];
    const t0 = Date.now();
    await postJsonStream(url, { model: 'm' }, 300, {}, (o) => lines.push(o));
    assert.ok(Date.now() - t0 > 600, 'the whole turn ran longer than twice the silence time');
    assert.equal(lines.length, 9);
  } finally { s.close(); }
});

test('a client that goes silent is cut after the silence time (stream)', async () => {
  const s = trickleServer(2, 800, 50); // two chunks, then 800 ms of nothing
  const url = await listen(s);
  try {
    await assert.rejects(postJsonStream(url, { model: 'm' }, 300, {}, () => {}), (e) => e.code === OLLAMA_ERROR_CODES.TIMEOUT && e.timeoutMs === 300);
  } finally { s.close(); }
});

test('a client that goes silent is cut after the silence time (non-stream)', async () => {
  const s = http.createServer((req, res) => { req.resume(); /* never answers */ });
  const url = await listen(s);
  try {
    await assert.rejects(postJson(url, { model: 'm' }, 300), (e) => e.code === OLLAMA_ERROR_CODES.TIMEOUT);
  } finally { s.closeAllConnections(); s.close(); }
});
