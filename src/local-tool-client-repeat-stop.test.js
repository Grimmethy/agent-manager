'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Escalation carries (owner 2026-12-10): no turn limit for Sonnet/Opus, one safety instead: runPlanWithTools({ repeatStop }) ends a run whose last repeatStop
// tool calls are the same read-only call with the same arguments (a model stuck re-asking: 2026-12-10 a carry read one file ~20 times without an edit).
// A local HTTP stub stands in for /api/chat (same pattern as local-tool-client-flake-rollback.test.js). Run: node --test src/local-tool-client-repeat-stop.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('fs');
const os = require('os');
const path = require('path');

function withServer(handler, fn) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/ps') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ models: [{ name: 'test-model' }] })); return; }
      handler(req, res);
    });
    server.listen(0, '127.0.0.1', async () => {
      try { await fn(`http://127.0.0.1:${server.address().port}`); resolve(); } catch (e) { reject(e); } finally { server.close(); }
    });
  });
}

function freshClient(baseUrl, repoRoot) {
  process.env.OLLAMA_URL = baseUrl;
  process.env.LOCAL_MODEL = 'test-model';
  process.env.LOCAL_TIMEOUT_MS = '5000';
  process.env.AGENT_MANAGER_REPO_ROOT = repoRoot;
  process.env.AGENT_MANAGER_PIPELINE_DIR = repoRoot;
  fs.mkdirSync(path.join(repoRoot, 'instances'), { recursive: true });
  delete require.cache[require.resolve('./local-tool-client.js')];
  delete require.cache[require.resolve('./config.js')];
  return require('./local-tool-client.js');
}

function readBody(req) { return new Promise((r) => { let d = ''; req.on('data', (c) => { d += c; }); req.on('end', () => r(JSON.parse(d || '{}'))); }); }
const toolTurn = (name, args) => JSON.stringify({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] }, done: true });
const textTurn = (content) => JSON.stringify({ message: { role: 'assistant', content }, done: true });

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repeat-stop-'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'line one\nline two\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'other\n');
  return dir;
}

test('repeatedCallTail: the last n calls one and the same read-only call; not for fewer, mixed, or write calls', () => {
  const { repeatedCallTail } = require('./local-tool-client.js');
  const read = (p, o) => ({ tool: 'read_file', args: { path: p, offset: o }, result: 'x' });
  assert.equal(repeatedCallTail([read('a', 1), read('a', 250), read('a', 250), read('a', 250)], 3), true);
  assert.equal(repeatedCallTail([read('a', 250), read('a', 250)], 3), false, 'only two');
  assert.equal(repeatedCallTail([read('a', 250), read('a', 240), read('a', 250)], 3), false, 'different arguments');
  assert.equal(repeatedCallTail([read('a', 250), read('b', 250), read('a', 250)], 3), false, 'different file');
  const write = { tool: 'write_file', args: { path: 'a', content: 'x' } };
  assert.equal(repeatedCallTail([write, write, write], 3), false, 'a write is work, not a stuck read');
  assert.equal(repeatedCallTail([read('a', 1), read('a', 1), read('a', 1)], 0), false, 'off');
});

test('no turn limit, repeat stop 3: a model re-asking the same read is stopped after the third identical call with a forced summary (reason repeat)', async () => {
  const dir = repo();
  let calls = 0;
  await withServer(async (req, res) => {
    const body = await readBody(req);
    calls += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (!body.tools || body.tools.length === 0) { res.end(textTurn('RESOLUTION: needs-human-decision\nstuck')); return; }
    res.end(toolTurn('read_file', { path: 'a.txt', offset: 1, limit: 20 }));
  }, async (url) => {
    const { runPlanWithTools } = freshClient(url, dir);
    const r = await runPlanWithTools({ prompt: 'fix it', maxTurns: Infinity, repeatStop: 3, forceSummaryOnCap: true, primaryRoot: dir, source: 'manual' });
    assert.equal(r.forcedSummary, true);
    assert.equal(r.forcedSummaryReason, 'repeat');
    assert.equal(r.toolCallLog.length, 3);
    assert.equal(calls, 4, 'three tool turns and the summary turn');
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('no turn limit: a model that keeps working (different reads) runs past the old 35-turn cap until it finishes on its own', async () => {
  const dir = repo();
  let calls = 0;
  await withServer(async (req, res) => {
    await readBody(req);
    calls += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (calls > 40) { res.end(textTurn('RESOLUTION: implemented\ndone')); return; }
    res.end(toolTurn('read_file', { path: calls % 2 ? 'a.txt' : 'b.txt', offset: calls, limit: 5 }));
  }, async (url) => {
    const { runPlanWithTools } = freshClient(url, dir);
    const r = await runPlanWithTools({ prompt: 'fix it', maxTurns: Infinity, repeatStop: 3, forceSummaryOnCap: true, primaryRoot: dir, source: 'manual' });
    assert.ok(!r.forcedSummary, JSON.stringify({ reason: r.forcedSummaryReason, turns: r.turnsUsed }));
    assert.equal(r.toolCallLog.length, 40);
    assert.match(r.response, /RESOLUTION: implemented/);
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('repeatStop 0 (every non-carry run): identical reads are not stopped; the turn cap ends the run as before', async () => {
  const dir = repo();
  await withServer(async (req, res) => {
    const body = await readBody(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (!body.tools || body.tools.length === 0) { res.end(textTurn('RESOLUTION: needs-human-decision\ncap')); return; }
    res.end(toolTurn('read_file', { path: 'a.txt', offset: 1, limit: 20 }));
  }, async (url) => {
    const { runPlanWithTools } = freshClient(url, dir);
    const r = await runPlanWithTools({ prompt: 'fix it', maxTurns: 5, forceSummaryOnCap: true, primaryRoot: dir, source: 'manual' });
    assert.equal(r.forcedSummaryReason, 'turns');
    assert.equal(r.toolCallLog.length, 5);
  });
  fs.rmSync(dir, { recursive: true, force: true });
});
