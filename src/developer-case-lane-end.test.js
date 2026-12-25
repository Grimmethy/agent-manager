'use strict';

// Run: node --test src/developer-case-lane-end.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { developerLaneEnd, runFailed } = require('./developer-case-lane-end.js');
const { readDeveloperCaseLog } = require('./developer-case-log.js');

const MODE_ENV = 'AGENT_MANAGER_DEVELOPER_TURNS';
const GOOD_RESPONSE = 'Done.\nRESOLUTION: implemented';
const LENGTH_RUN = {
  stage: 'agentic-write', taskId: 'T-101', featureId: 'F-1', response: '',
  turns: [{ endClass: 'tool-calls' }, { endClass: 'length' }],
};

function recorder() {
  const calls = { route: [] };
  return {
    calls,
    routeAndLog: (input) => { calls.route.push(input); return { action: 'developer' }; },
  };
}

// Async-aware: restores the env only after the awaited run has finished (runPlanWithTools reads the env later, inside its async body).
async function withEnvAsync(value, fn) {
  const prev = process.env[MODE_ENV];
  if (value === undefined) delete process.env[MODE_ENV]; else process.env[MODE_ENV] = value;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env[MODE_ENV]; else process.env[MODE_ENV] = prev;
  }
}

function withEnv(value, fn) {
  const prev = process.env[MODE_ENV];
  if (value === undefined) delete process.env[MODE_ENV]; else process.env[MODE_ENV] = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env[MODE_ENV]; else process.env[MODE_ENV] = prev;
  }
}

test('off: a failed write run is not routed', () => {
  const r = recorder();
  assert.equal(developerLaneEnd(LENGTH_RUN, { mode: 'off', routeAndLog: r.routeAndLog }), undefined);
  assert.equal(r.calls.route.length, 0);
});

test('unset env is off', () => {
  const r = recorder();
  withEnv(undefined, () => developerLaneEnd(LENGTH_RUN, { routeAndLog: r.routeAndLog }));
  assert.equal(r.calls.route.length, 0);
});

test('an unknown env value (on, yes) acts as off', () => {
  for (const v of ['on', 'yes']) {
    const r = recorder();
    withEnv(v, () => developerLaneEnd(LENGTH_RUN, { routeAndLog: r.routeAndLog }));
    assert.equal(r.calls.route.length, 0, v);
  }
});

test('dry-run: a failed write run is routed exactly once with its feature id', () => {
  const r = recorder();
  assert.equal(developerLaneEnd(LENGTH_RUN, { mode: 'dry-run', routeAndLog: r.routeAndLog }), undefined);
  assert.equal(r.calls.route.length, 1);
  assert.equal(r.calls.route[0].featureId, 'F-1');
  assert.equal(r.calls.route[0].taskId, 'T-101');
});

test('dry-run: a successful write run is not routed', () => {
  const r = recorder();
  const run = { stage: 'agentic-write', taskId: 'T-1', featureId: 'F-1', turns: [{ endClass: 'stop' }], response: GOOD_RESPONSE };
  developerLaneEnd(run, { mode: 'dry-run', routeAndLog: r.routeAndLog });
  assert.equal(r.calls.route.length, 0);
  assert.equal(runFailed(run.turns[0], run.response), false);
});

test('dry-run: a run with several tool turns and a length end is routed once', () => {
  const r = recorder();
  const run = {
    stage: 'agentic-write', taskId: 'T-1', featureId: 'F-1', response: '',
    turns: [{ endClass: 'tool-calls' }, { endClass: 'tool-calls' }, { endClass: 'tool-calls' }, { endClass: 'length' }],
  };
  developerLaneEnd(run, { mode: 'dry-run', routeAndLog: r.routeAndLog });
  assert.equal(r.calls.route.length, 1);
});

test('dry-run: a developer turn does not open a case', () => {
  const r = recorder();
  developerLaneEnd({ ...LENGTH_RUN, stage: 'developer-case' }, { mode: 'dry-run', routeAndLog: r.routeAndLog });
  assert.equal(r.calls.route.length, 0);
});

test('dry-run: chat and plan runs are not routed', () => {
  const r = recorder();
  developerLaneEnd({ ...LENGTH_RUN, stage: 'chat' }, { mode: 'dry-run', routeAndLog: r.routeAndLog });
  developerLaneEnd({ ...LENGTH_RUN, stage: 'plan' }, { mode: 'dry-run', routeAndLog: r.routeAndLog });
  assert.equal(r.calls.route.length, 0);
});

test('dry-run: a throwing routing dependency does not throw out of the lane end', () => {
  assert.doesNotThrow(() => developerLaneEnd(LENGTH_RUN, {
    mode: 'dry-run', routeAndLog: () => { throw new Error('boom'); },
  }));
});

// Integration: a local fake model answers a failing write run through runPlanWithTools.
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
const textTurn = (content) => JSON.stringify({ message: { role: 'assistant', content }, done: true });

function runOnce(mode, dir, url) {
  const { runPlanWithTools } = freshClient(url, dir);
  return withEnvAsync(mode, () => runPlanWithTools({
    prompt: 'fix it', maxTurns: 3, primaryRoot: dir, source: 'manual', allowWrite: true,
    stage: 'agentic-write', taskId: 'T-INT', featureId: 'F-INT',
  }));
}

test('through runPlanWithTools: dry-run logs the feature id and returns the same result as off', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-end-'));
  let off = null;
  let on = null;
  await withServer(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(textTurn('I stopped without a resolution line.'));
  }, async (url) => {
    off = await runOnce('off', dir, url);
    on = await runOnce('dry-run', dir, url);
  });
  // timings holds wall-clock model-call durations, which differ run to run; every other field must match.
  const strip = (r) => { const { timings, ...rest } = r; return rest; };
  assert.deepEqual(strip(on), strip(off));
  const log = readDeveloperCaseLog(dir);
  const hit = log.entries.find((e) => e.featureId === 'F-INT');
  assert.ok(hit, JSON.stringify(log.entries));
  fs.rmSync(dir, { recursive: true, force: true });
});
