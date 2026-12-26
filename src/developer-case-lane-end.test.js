'use strict';

// Run: node --test src/developer-case-lane-end.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { developerLaneEnd, runFailed, runPendingDeveloperTurn } = require('./developer-case-lane-end.js');
const { readDeveloperCaseLog } = require('./developer-case-log.js');
const { createDeveloperCaseQueue } = require('./developer-case-queue.js');

const MODE_ENV = 'AGENT_MANAGER_DEVELOPER_TURNS';
const GOOD_RESPONSE = 'Done.\nRESOLUTION: implemented';
const LENGTH_RUN = {
  stage: 'agentic-write', taskId: 'T-101', featureId: 'F-1', response: '',
  turns: [{ endClass: 'tool-calls' }, { endClass: 'length' }],
};
const GOOD_RUN = { stage: 'agentic-write', taskId: 'T-1', featureId: 'F-1', turns: [{ endClass: 'stop' }], response: GOOD_RESPONSE };
// A real-shaped draft record: a feature slug and a module (first path in promptContext.files).
const TASK = { id: 'T-101', featureSlug: 'F-1', promptContext: { files: ['src/a.js'] } };

// Fakes for the turn and the applier; the queue is the REAL one, wrapped only to record claims and releases.
function lanes(opts = {}) {
  const turns = [];
  const logs = [];
  const routes = [];
  const applied = [];
  const claims = [];
  const releases = [];
  const real = createDeveloperCaseQueue();
  const deps = {
    mode: 'on',
    routeAndLog: (input, o) => { routes.push({ input, level: o.level }); return { action: 'developer', causeClass: 'context-cut-off' }; },
    runDeveloperTurn: async ({ caseInput, level }) => {
      turns.push({ caseInput, level });
      if (opts.throws) throw new Error('turn failed');
      return opts.handoff === undefined ? null : opts.handoff;
    },
    applyHandoff: async (h) => { applied.push(h); return opts.applyResult || { ok: true }; },
    logDeveloperCase: (e) => { logs.push(e); return true; },
    createDeveloperCaseQueue: () => ({
      enqueue: (c) => real.enqueue(c),
      claimNext: () => { const c = real.claimNext(); if (c) claims.push(c.id); return c; },
      release: (c) => { releases.push(c && c.id); return real.release(c); },
      stats: () => real.stats(),
    }),
  };
  return { deps, turns, logs, routes, applied, claims, releases };
}

// Clears any remembered run without running a turn.
async function clearPending() {
  await runPendingDeveloperTurn({}, { mode: 'off' });
}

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

test('an unknown env value (yes, maybe) acts as off', async () => {
  for (const v of ['yes', 'maybe']) {
    const r = recorder();
    const l = lanes();
    withEnv(v, () => developerLaneEnd(LENGTH_RUN, { routeAndLog: r.routeAndLog }));
    assert.equal(r.calls.route.length, 0, v);
    withEnv(v, () => developerLaneEnd(LENGTH_RUN, { routeAndLog: l.deps.routeAndLog }));
    await runPendingDeveloperTurn(TASK, { ...l.deps, mode: undefined });
    assert.equal(l.turns.length, 0, v);
  }
});

test('unset env is off for the turn too: nothing is remembered', async () => {
  await clearPending();
  const l = lanes();
  withEnv(undefined, () => developerLaneEnd(LENGTH_RUN, { routeAndLog: l.deps.routeAndLog }));
  await runPendingDeveloperTurn(TASK, l.deps);
  assert.equal(l.turns.length, 0);
});

test('env value on is accepted', async () => {
  await clearPending();
  const l = lanes({ handoff: { kind: 'archive', reason: 'done' } });
  withEnv('on', () => developerLaneEnd(LENGTH_RUN, { routeAndLog: l.deps.routeAndLog }));
  assert.equal(l.routes.length, 0);
  await withEnvAsync('on', () => runPendingDeveloperTurn(TASK, { ...l.deps, mode: undefined }));
  assert.equal(l.turns.length, 1);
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

test('off and dry-run run no developer turn, even with a remembered run', async () => {
  for (const mode of ['off', 'dry-run']) {
    await clearPending();
    const l = lanes();
    developerLaneEnd(LENGTH_RUN, { mode: 'on', routeAndLog: l.deps.routeAndLog });
    await runPendingDeveloperTurn(TASK, { ...l.deps, mode });
    assert.equal(l.turns.length, 0, mode);
  }
});

test('on: a failed write run is only remembered; the turn runs once, with a real-shaped record accepted by enqueue', async () => {
  await clearPending();
  const l = lanes({ handoff: { kind: 'archive', reason: 'done' } });
  developerLaneEnd(LENGTH_RUN, { mode: 'on', routeAndLog: l.deps.routeAndLog });
  assert.equal(l.routes.length, 0);
  assert.equal(l.turns.length, 0);
  await runPendingDeveloperTurn(TASK, l.deps);
  assert.equal(l.routes.length, 1);
  assert.equal(l.routes[0].level, 'feature-developer');
  assert.equal(l.routes[0].input.taskId, 'T-101');
  assert.equal(l.turns.length, 1);
  assert.equal(l.turns[0].caseInput.featureId, 'F-1');
  assert.equal(l.turns[0].caseInput.module, 'src/a.js');
  assert.equal(l.turns[0].level, 'feature-developer');
  assert.equal(l.applied.length, 1);
});

test('on: a throwing turn and a null turn both reach general-developer in the same call, then design-gap', async () => {
  for (const opts of [{ throws: true }, { handoff: null }]) {
    await clearPending();
    const l = lanes(opts);
    developerLaneEnd(LENGTH_RUN, { mode: 'on' });
    await runPendingDeveloperTurn(TASK, l.deps);
    assert.deepEqual(l.turns.map((t) => t.level), ['feature-developer', 'general-developer']);
    assert.equal(l.turns[1].caseInput.module, 'src/a.js');
    assert.ok(l.logs.some((e) => e.level === 'design-gap' && e.outcome === 'design-gap'));
  }
});

test('on: no feature starts at general-developer', async () => {
  await clearPending();
  const l = lanes({ handoff: null });
  developerLaneEnd(LENGTH_RUN, { mode: 'on' });
  await runPendingDeveloperTurn({ id: 'T-101', promptContext: { files: [{ path: 'src/b.js' }] } }, l.deps);
  assert.equal(l.turns.length, 1);
  assert.equal(l.turns[0].level, 'general-developer');
  assert.equal(l.turns[0].caseInput.featureId, null);
  assert.equal(l.turns[0].caseInput.module, 'src/b.js');
});

test('on: neither feature nor module is only logged as design-gap', async () => {
  await clearPending();
  const l = lanes();
  developerLaneEnd(LENGTH_RUN, { mode: 'on' });
  await runPendingDeveloperTurn({ id: 'T-101' }, l.deps);
  assert.equal(l.turns.length, 0);
  assert.equal(l.routes.length, 1);
  assert.equal(l.routes[0].level, 'design-gap');
});

test('on: release is called once for each claim, including when the turn throws', async () => {
  await clearPending();
  const l = lanes({ throws: true });
  developerLaneEnd(LENGTH_RUN, { mode: 'on' });
  await runPendingDeveloperTurn(TASK, l.deps);
  assert.equal(l.claims.length, 2);
  assert.deepEqual(l.releases, l.claims);
});

test('on: a handoff that is applied releases its one claim', async () => {
  await clearPending();
  const l = lanes({ handoff: { kind: 'archive', reason: 'done' } });
  developerLaneEnd(LENGTH_RUN, { mode: 'on' });
  await runPendingDeveloperTurn(TASK, l.deps);
  assert.equal(l.claims.length, 1);
  assert.deepEqual(l.releases, l.claims);
});

test('on: an applyHandoff refusal is logged and ends the case', async () => {
  await clearPending();
  const l = lanes({ handoff: { kind: 'archive', reason: 'done' }, applyResult: { ok: false, error: 'nope' } });
  developerLaneEnd(LENGTH_RUN, { mode: 'on' });
  await runPendingDeveloperTurn(TASK, l.deps);
  assert.equal(l.turns.length, 1);
  assert.ok(l.logs.some((e) => e.outcome === 'apply-refused'));
});

test('on: a second call runs nothing', async () => {
  await clearPending();
  const l = lanes({ handoff: { kind: 'archive', reason: 'done' } });
  developerLaneEnd(LENGTH_RUN, { mode: 'on' });
  await runPendingDeveloperTurn(TASK, l.deps);
  await runPendingDeveloperTurn(TASK, l.deps);
  assert.equal(l.turns.length, 1);
});

test('on: a later failed write run replaces the remembered one; a passing write run clears it', async () => {
  await clearPending();
  const l = lanes({ handoff: { kind: 'archive', reason: 'done' } });
  developerLaneEnd({ ...LENGTH_RUN, taskId: 'T-1' }, { mode: 'on' });
  developerLaneEnd({ ...LENGTH_RUN, taskId: 'T-2' }, { mode: 'on' });
  await runPendingDeveloperTurn(TASK, l.deps);
  assert.equal(l.turns.length, 1);
  assert.equal(l.turns[0].caseInput.taskId, 'T-2');

  const m = lanes({ handoff: { kind: 'archive', reason: 'done' } });
  developerLaneEnd(LENGTH_RUN, { mode: 'on' });
  developerLaneEnd(GOOD_RUN, { mode: 'on' });
  await runPendingDeveloperTurn(TASK, m.deps);
  assert.equal(m.turns.length, 0);
});

test('on: a throwing routing dependency in the turn path does not throw out of the call', async () => {
  await clearPending();
  const l = lanes();
  l.deps.routeAndLog = () => { throw new Error('boom'); };
  developerLaneEnd(LENGTH_RUN, { mode: 'on' });
  await assert.doesNotReject(runPendingDeveloperTurn(TASK, l.deps));
  assert.ok(l.logs.some((e) => e.outcome === 'lane-error'));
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

test('main(): the task file and the stdout result are written before the developer turn starts', () => {
  const src = fs.readFileSync(path.join(__dirname, 'local-draft.js'), 'utf8');
  const body = src.slice(src.indexOf('async function main()'));
  const turnAt = body.indexOf('await runPendingDeveloperTurn(task)');
  assert.ok(turnAt > 0, 'main() awaits the developer turn');
  const stdoutAt = body.lastIndexOf('process.stdout.write(JSON.stringify(result));', turnAt);
  const saveAt = body.lastIndexOf('writeTaskJson(taskPath, task);', turnAt);
  assert.ok(saveAt > 0 && stdoutAt > saveAt && turnAt > stdoutAt, `save ${saveAt} stdout ${stdoutAt} turn ${turnAt}`);
});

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
