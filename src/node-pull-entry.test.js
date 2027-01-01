'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for src/node-pull-entry.js buildDaemonDeps(): repo name derivation, the ensureRepo adapter, the one-task-at-a-time worker-free check,
// the pause marker and the class filter. The repo-ensure module is injected (overrides.ensure) so no git runs. Temp dirs only, no network, no timers.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildDaemonDeps, repoNameFromUrl, parseClasses, PAUSE_MARKER } = require('./node-pull-entry.js');
const { maxTasks, countHeldTasks, heldTaskIds, inFlightTaskIds, REGISTRY_MAX_HELD_IDS } = require('./node-pull-entry.js');

test('held list: finished ids come newest file first, and a limit keeps the newest', (t) => {
  const { pipelineDir } = setup(t);
  for (let i = 1; i <= 5; i += 1) {
    put(pipelineDir, 'blocked', 't' + i, {});
    fs.utimesSync(path.join(pipelineDir, 'queue', 'blocked', 't' + i + '.json'), 1000 + i, 1000 + i);
  }
  assert.deepEqual(heldTaskIds(pipelineDir, 3), ['t5', 't4', 't3']);
});

test('held list: working claims come before finished ids, even when the finished id is newer', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'adhoc', 'w1', {});
  fs.utimesSync(path.join(pipelineDir, 'queue', 'adhoc', 'w1.json'), 1000, 1000);
  put(pipelineDir, 'blocked', 'f1', {});
  fs.utimesSync(path.join(pipelineDir, 'queue', 'blocked', 'f1.json'), 9000, 9000);
  assert.deepEqual(heldTaskIds(pipelineDir), ['w1', 'f1']);
});

test('held list logs one line only when the list is cut', (t) => {
  const { pipelineDir } = setup(t);
  for (let i = 1; i <= 4; i += 1) put(pipelineDir, 'adhoc', 'a' + i, {});
  const lines = [];
  const log = (line) => lines.push(line);
  assert.equal(heldTaskIds(pipelineDir, 2, log).length, 2);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /4/);
  assert.match(lines[0], /2/);
  assert.equal(heldTaskIds(pipelineDir, 10, log).length, 4);
  assert.equal(lines.length, 1);
});

test('held list: a finished entry whose stat fails stays in the list, after the readable ones', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'blocked', 'ok1', {});
  put(pipelineDir, 'blocked', 'ok2', {});
  const dir = path.join(pipelineDir, 'queue', 'blocked');
  fs.utimesSync(path.join(dir, 'ok1.json'), 1000, 1000);
  fs.utimesSync(path.join(dir, 'ok2.json'), 2000, 2000);
  fs.symlinkSync(path.join(dir, 'missing-target'), path.join(dir, 'x.json'));
  assert.deepEqual(heldTaskIds(pipelineDir), ['ok2', 'ok1', 'x']);
});

test('heldIds(log, limit) keeps the newest ids, logs the cut line once, and an undefined limit uses the default', (t) => {
  const { env, pipelineDir } = setup(t);
  for (let i = 1; i <= 4; i += 1) {
    put(pipelineDir, 'blocked', 'h' + i, {});
    fs.utimesSync(path.join(pipelineDir, 'queue', 'blocked', 'h' + i + '.json'), 1000 + i, 1000 + i);
  }
  const deps = buildDaemonDeps(env);
  const lines = [];
  assert.deepEqual(deps.heldIds((line) => lines.push(line), 2), ['h4', 'h3']);
  assert.deepEqual(lines, ['held list cut: 4 held ids, sent 2']);
  assert.equal(deps.heldIds(() => {}).length, 4, 'undefined limit is the default, so 4 ids are not cut');
});

const { blockedTaskDetails, planBlockedDetails } = require('./node-pull-entry.js');

test('blockedTaskDetails and planBlockedDetails are exported functions', () => {
  assert.equal(typeof blockedTaskDetails, 'function');
  assert.equal(typeof planBlockedDetails, 'function');
});

test('blockedTaskDetails reads blockedReason and the optional fields of a queue/blocked record; invalid JSON and a missing record give { id }', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'blocked', 'b1', { blockedReason: 'needs a human', priorPartialDiff: 'diff --git a/x b/x', agenticContinuationCount: 2, isAgenticContinuation: false });
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'blocked', 'bad.json'), '{ not json');
  assert.deepEqual(blockedTaskDetails(pipelineDir, ['b1', 'bad', 'missing']), [
    { id: 'b1', blockedReason: 'needs a human', priorPartialDiff: 'diff --git a/x b/x', agenticContinuationCount: 2, isAgenticContinuation: false },
    { id: 'bad' },
    { id: 'missing' },
  ]);
  assert.deepEqual(blockedTaskDetails(pipelineDir, 'nope'), []);
});

test('planBlockedDetails skips an id whose mtime equals the acked mtime and sends a changed one', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'blocked', 'same', { blockedReason: 'r1' });
  put(pipelineDir, 'blocked', 'moved', { blockedReason: 'r2' });
  const dir = path.join(pipelineDir, 'queue', 'blocked');
  fs.utimesSync(path.join(dir, 'same.json'), 1000, 1000);
  fs.utimesSync(path.join(dir, 'moved.json'), 2000, 2000);
  const plan = planBlockedDetails(pipelineDir, ['same', 'moved'], { same: 1000000, moved: 1500000 }, 100000);
  assert.deepEqual(plan.details, [{ id: 'moved', blockedReason: 'r2' }]);
  assert.deepEqual(plan.mtimes, { moved: 2000000 });
  assert.deepEqual(plan.deferred, []);
});

test('planBlockedDetails sends an oversize detail with blockedReason and diffOmitted and no priorPartialDiff', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'blocked', 'huge', { blockedReason: 'too big to send whole', priorPartialDiff: 'x'.repeat(5000) });
  const plan = planBlockedDetails(pipelineDir, ['huge'], {}, 300);
  assert.deepEqual(plan.details, [{ id: 'huge', blockedReason: 'too big to send whole', diffOmitted: true }]);
  assert.equal(Object.prototype.hasOwnProperty.call(plan.details[0], 'priorPartialDiff'), false);
  assert.deepEqual(plan.deferred, []);
});

test('planBlockedDetails defers a detail that does not fit the remaining budget, and never cuts its priorPartialDiff', (t) => {
  const { pipelineDir } = setup(t);
  const diff = 'y'.repeat(150);
  put(pipelineDir, 'blocked', 'a', { blockedReason: 'first', priorPartialDiff: diff });
  put(pipelineDir, 'blocked', 'b', { blockedReason: 'second', priorPartialDiff: diff });
  const plan = planBlockedDetails(pipelineDir, ['a', 'b'], {}, 300);
  assert.equal(plan.details.length, 1);
  assert.equal(plan.details[0].id, 'a');
  assert.equal(plan.details[0].priorPartialDiff, diff);
  assert.deepEqual(plan.deferred, ['b']);
  assert.equal(plan.mtimes.b, undefined);
});

test('a detail from blockedTaskDetails carries the field the registry heartbeat reads (blockedReason)', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'blocked', 'reg1', { blockedReason: 'the node analysis' });
  const payload = { blockedDetails: blockedTaskDetails(pipelineDir, ['reg1']) };
  // Mirrors src/node-registry-server.js handleHeartbeat: find the entry by id, then read detailEntry.blockedReason.
  const detailEntry = payload.blockedDetails.find((d) => d && d.id === 'reg1');
  const reason = (detailEntry && detailEntry.blockedReason) ? detailEntry.blockedReason : 'blocked on the node';
  assert.equal(reason, 'the node analysis');
});

test('REGISTRY_MAX_HELD_IDS is exported and equals 5000', () => {
  assert.equal(REGISTRY_MAX_HELD_IDS, 5000);
});

test('a record in queue/node-review/ is held and in flight; with 7 as the limit and 5 held, a claim is still allowed', (t) => {
  const { env, pipelineDir } = setup(t, { AGENT_MANAGER_NODE_MAX_TASKS: '7' });
  for (let i = 1; i <= 5; i += 1) put(pipelineDir, 'node-review', 'r' + i, { leasedTo: NODE });
  const counted = countHeldTasks(pipelineDir, NODE);
  assert.equal(counted.held_total, 5);
  assert.equal(counted.held_counted, 5);
  assert.deepEqual(inFlightTaskIds(pipelineDir).sort(), ['r1', 'r2', 'r3', 'r4', 'r5']);
  assert.equal(buildDaemonDeps(env).isWorkerFree(), true, '5 held of 7');
  assert.equal(buildDaemonDeps(env).isWorkerFree(1), true, '5 held + 1 arriving = 6, below 7');
  assert.equal(buildDaemonDeps(env).isWorkerFree(2), false, '5 held + 2 arriving = 7, reaches 7');
});

const NODE = 'grimm';

function setup(t, extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pull-entry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pipelineDir = path.join(root, 'pipeline');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const env = { HOME: root, AGENT_MANAGER_PIPELINE_DIR: pipelineDir, AGENT_MANAGER_NODE_ID: NODE, AGENT_MANAGER_STATE_DIR: stateDir, ...extraEnv };
  return { root, pipelineDir, stateDir, env };
}

function put(pipelineDir, rel, id, record) {
  const dir = path.join(pipelineDir, 'queue', rel);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id, ...record }));
}

test('repo names come from the last path segment without .git; nothing usable gives an empty name', () => {
  assert.equal(repoNameFromUrl('https://github.com/o/r.git'), 'r');
  assert.equal(repoNameFromUrl('https://github.com/o/r'), 'r');
  assert.equal(repoNameFromUrl('https://github.com/o/r/'), 'r');
  assert.equal(repoNameFromUrl('https://github.com/o/my.repo.git'), 'my.repo');
  for (const bad of ['', '///', undefined, null]) assert.equal(repoNameFromUrl(bad), '', String(bad));
});

test('ensureRepo derives the name, passes baseBranch and env, and returns the ok result', async (t) => {
  const { env } = setup(t);
  const calls = [];
  const deps = buildDaemonDeps(env, { ensure: (spec, opts) => { calls.push({ spec, opts }); return { ok: true, path: '/repos/r', head: 'abc', updated: true }; } });
  const out = await deps.ensureRepo({ remoteUrl: 'https://github.com/o/r.git', baseBranch: 'master' });
  assert.deepEqual(out, { ok: true, path: '/repos/r', head: 'abc', updated: true });
  assert.deepEqual(calls[0].spec, { name: 'r', remoteUrl: 'https://github.com/o/r.git', baseBranch: 'master' });
  assert.equal(calls[0].opts.env, env);
});

test('ensureRepo throws with the reason on ok:false, on no result, and when no name can be derived', async (t) => {
  const { env } = setup(t);
  const failing = buildDaemonDeps(env, { ensure: () => ({ ok: false, reason: 'clone failed' }) });
  await assert.rejects(() => failing.ensureRepo({ remoteUrl: 'https://github.com/o/r.git' }), /clone failed/);
  const silent = buildDaemonDeps(env, { ensure: () => undefined });
  await assert.rejects(() => silent.ensureRepo({ remoteUrl: 'https://github.com/o/r.git' }), /ensureRepo failed/);
  let called = 0;
  const counting = buildDaemonDeps(env, { ensure: () => { called += 1; return { ok: true }; } });
  await assert.rejects(() => counting.ensureRepo({ remoteUrl: '' }), /repo name/);
  await assert.rejects(() => counting.ensureRepo(undefined), /repo name/);
  assert.equal(called, 0);
});

test('isWorkerFree(n) counts n arrivals against the max; isWorkerFree() with no argument is unchanged', (t) => {
  const { env, pipelineDir } = setup(t, { AGENT_MANAGER_NODE_MAX_TASKS: '3' });
  put(pipelineDir, 'adhoc', 't1', { leasedTo: NODE });
  const deps = buildDaemonDeps(env);
  assert.equal(deps.isWorkerFree(), true, '1 held of 3, no arrivals');
  assert.equal(deps.isWorkerFree(0), true, 'explicit 0 is the same');
  assert.equal(deps.isWorkerFree(1), true, '1 held + 1 arriving = 2, below 3');
  assert.equal(deps.isWorkerFree(2), false, '1 held + 2 arriving = 3, reaches 3');
  put(pipelineDir, 'adhoc', 't2', { leasedTo: NODE });
  assert.equal(deps.isWorkerFree(), true, '2 held of 3, no arrivals');
  assert.equal(deps.isWorkerFree(1), false, '2 held + 1 arriving = 3, reaches 3');
});

test('a supplied overrides.ensure is used and its promised result is awaited; ok:false still throws', async (t) => {
  const { env } = setup(t);
  const awaited = buildDaemonDeps(env, { ensure: () => Promise.resolve({ ok: true, path: '/repos/r' }) });
  assert.deepEqual(await awaited.ensureRepo({ remoteUrl: 'https://github.com/o/r.git' }), { ok: true, path: '/repos/r' });
  const failing = buildDaemonDeps(env, { ensure: async () => ({ ok: false, reason: 'boom' }) });
  await assert.rejects(() => failing.ensureRepo({ remoteUrl: 'https://github.com/o/r.git' }), /boom/);
});

test('the worker is free on empty or missing queues', (t) => {
  const { env, pipelineDir } = setup(t);
  assert.equal(buildDaemonDeps(env).isWorkerFree(), true, 'no directories at all');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });
  assert.equal(buildDaemonDeps(env).isWorkerFree(), true, 'empty adhoc');
});

test('a record leased to this node in adhoc, pending or a drafting worker folder makes the worker not free', (t) => {
  for (const rel of ['adhoc', 'pending', path.join('drafting', 'worker-x')]) {
    const { env, pipelineDir } = setup(t);
    put(pipelineDir, rel, 't1', { leasedTo: NODE });
    assert.equal(buildDaemonDeps(env).isWorkerFree(), false, rel);
  }
});

test('records leased to another node or not leased do not count, and neither do non-json files or bad json', (t) => {
  const { env, pipelineDir } = setup(t);
  put(pipelineDir, 'adhoc', 'other', { leasedTo: 'someone-else' });
  put(pipelineDir, 'pending', 'plain', {});
  put(pipelineDir, path.join('drafting', 'worker-x'), 'mine-elsewhere', { leasedTo: 'wok' });
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'adhoc', 'broken.json'), '{ not json');
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'adhoc', 'note.txt'), JSON.stringify({ leasedTo: NODE }));
  assert.equal(buildDaemonDeps(env).isWorkerFree(), true);
});

test('FF-1: a drafting record with deferUntil in the future is not counted as held; past-deferred and no-deferUntil records still are', (t) => {
  const { env, pipelineDir } = setup(t);
  const draftingDir = path.join(pipelineDir, 'queue', 'drafting', 'worker-x');
  fs.mkdirSync(draftingDir, { recursive: true });
  // Past deferUntil: should be counted (resumable)
  put(pipelineDir, path.join('drafting', 'worker-x'), 'past', { leasedTo: NODE, deferUntil: new Date(Date.now() - 60000).toISOString() });
  // Future deferUntil: should NOT be counted
  put(pipelineDir, path.join('drafting', 'worker-x'), 'future', { leasedTo: NODE, deferUntil: new Date(Date.now() + 3600000).toISOString() });
  // No deferUntil: should be counted (unchanged behavior)
  put(pipelineDir, path.join('drafting', 'worker-x'), 'none', { leasedTo: NODE });
  assert.equal(buildDaemonDeps(env).isWorkerFree(), false, 'past + none still hold the node');
  const { held_counted } = countHeldTasks(pipelineDir, NODE);
  assert.equal(held_counted, 2, 'past and none count, future does not');
});

test('FF-1: adhoc/pending records are never filtered by deferUntil', (t) => {
  const { env, pipelineDir } = setup(t);
  // adhoc with future deferUntil still counts (deferUntil only matters for drafting)
  put(pipelineDir, 'adhoc', 'adhoc-deferred', { leasedTo: NODE, deferUntil: new Date(Date.now() + 3600000).toISOString() });
  assert.equal(buildDaemonDeps(env).isWorkerFree(), false);
  const { held_counted } = countHeldTasks(pipelineDir, NODE);
  assert.equal(held_counted, 1);
});

test('an unset node id or pipeline dir, and an unreadable directory, count as not free', (t) => {
  const { env, pipelineDir } = setup(t);
  const noId = { ...env }; delete noId.AGENT_MANAGER_NODE_ID;
  assert.equal(buildDaemonDeps(noId).isWorkerFree(), false);
  const noDir = { ...env }; delete noDir.AGENT_MANAGER_PIPELINE_DIR;
  assert.equal(buildDaemonDeps(noDir).isWorkerFree(), false);
  fs.mkdirSync(path.join(pipelineDir, 'queue'), { recursive: true });
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'adhoc'), 'a file where a directory should be');
  assert.equal(buildDaemonDeps(env).isWorkerFree(), false, 'adhoc is a file: readdir fails with ENOTDIR');
});

test('the pause marker in the state dir pauses the daemon; without it the daemon is not paused', (t) => {
  const { env, stateDir } = setup(t);
  const deps = buildDaemonDeps(env);
  assert.equal(deps.isPaused(), false);
  fs.writeFileSync(path.join(stateDir, PAUSE_MARKER), '');
  assert.equal(deps.isPaused(), true);
  assert.equal(PAUSE_MARKER, 'node-pull-paused');
});

test('without AGENT_MANAGER_STATE_DIR the marker lives under HOME/.local/state/agent-manager', (t) => {
  const { env, root } = setup(t);
  delete env.AGENT_MANAGER_STATE_DIR;
  const dir = path.join(root, '.local', 'state', 'agent-manager');
  fs.mkdirSync(dir, { recursive: true });
  const deps = buildDaemonDeps(env);
  assert.equal(deps.isPaused(), false);
  fs.writeFileSync(path.join(dir, PAUSE_MARKER), '');
  assert.equal(deps.isPaused(), true);
});

test('classes come from AGENT_MANAGER_NODE_CLASSES, trimmed with empty entries dropped, else undefined', (t) => {
  assert.deepEqual(parseClasses(' adhoc , ,pending '), ['adhoc', 'pending']);
  for (const none of ['', '  ', ',,', undefined]) assert.equal(parseClasses(none), undefined, String(none));
  const { env } = setup(t, { AGENT_MANAGER_NODE_CLASSES: 'adhoc,pending' });
  assert.deepEqual(buildDaemonDeps(env).classes, ['adhoc', 'pending']);
  const { env: bare } = setup(t);
  assert.equal(buildDaemonDeps(bare).classes, undefined);
});

test('a broken json file does not hide a leased record that comes after it, and an unreadable drafting directory counts as not free', (t) => {
  const { env, pipelineDir } = setup(t);
  const dir = path.join(pipelineDir, 'queue', 'adhoc');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a-broken.json'), '{ not json');
  fs.writeFileSync(path.join(dir, 'z-mine.json'), JSON.stringify({ id: 'z-mine', leasedTo: NODE }));
  assert.equal(buildDaemonDeps(env).isWorkerFree(), false);
  fs.rmSync(path.join(dir, 'z-mine.json'));
  assert.equal(buildDaemonDeps(env).isWorkerFree(), true);
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'drafting'), 'a file where a directory should be');
  assert.equal(buildDaemonDeps(env).isWorkerFree(), false);
});

// ---- the standalone entry of src/node-pull.js ----

const http = require('node:http');
const { spawn } = require('node:child_process');

const PULL = path.join(__dirname, 'node-pull.js');

test('the --daemon entry lazily requires node-pull-entry.js and passes buildDaemonDeps(process.env); importing node-pull.js does not load it', () => {
  const src = fs.readFileSync(PULL, 'utf8');
  const entry = src.slice(src.indexOf('if (require.main === module'));
  assert.match(entry, /deps: require\('\.\/node-pull-entry\.js'\)\.buildDaemonDeps\(process\.env\)/);
  assert.equal(src.slice(0, src.indexOf('if (require.main === module')).includes('node-pull-entry'), false);
  const entryPath = require.resolve('./node-pull-entry.js');
  const pullPath = require.resolve('./node-pull.js');
  delete require.cache[entryPath];
  delete require.cache[pullPath];
  require('./node-pull.js');
  assert.equal(Object.prototype.hasOwnProperty.call(require.cache, entryPath), false);
});

// Runs `node src/node-pull.js --daemon` for ~1.5 s against a loopback claim server and returns the claim requests it saw.
function runDaemon(t, { paused }) {
  return new Promise((resolve, reject) => {
    const { root, pipelineDir, stateDir } = setup(t);
    fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });
    fs.mkdirSync(path.join(root, 'repos'), { recursive: true });
    const tokenFile = path.join(root, 'token');
    fs.writeFileSync(tokenFile, 'tok\n');
    if (paused) fs.writeFileSync(path.join(stateDir, PAUSE_MARKER), '');
    // A git that fails at once: no network, and no clone that outlives the killed daemon and writes into the temp folder while it is removed (ENOTEMPTY).
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        seen.push({ auth: req.headers.authorization, body: JSON.parse(body || '{}') });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, task: { id: 't-smoke', title: 'x' }, lease: {}, repo: { remoteUrl: 'https://github.com/o/r.git' } }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const claimUrl = 'http://127.0.0.1:' + server.address().port + '/claim';
      const child = spawn(process.execPath, [PULL, '--daemon'], {
        env: { PATH: bin + path.delimiter + process.env.PATH, HOME: root, AGENT_MANAGER_CLAIM_URL: claimUrl, AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile, AGENT_MANAGER_NODE_ID: NODE,
          AGENT_MANAGER_PIPELINE_DIR: pipelineDir, AGENT_MANAGER_STATE_DIR: stateDir, AGENT_MANAGER_NODE_REPOS_DIR: path.join(root, 'repos'), GIT_TERMINAL_PROMPT: '0' },
        stdio: 'ignore',
      });
      child.on('error', reject);
      const finish = () => {
        child.kill('SIGKILL');
        server.close(() => resolve(seen));
      };
      setTimeout(finish, 1500);
    });
  });
}

test('a started daemon makes exactly one claim with body {id, inflight: []} (nothing in flight is still said) and the bearer token', async (t) => {
  const seen = await runDaemon(t, { paused: false });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].body, { id: NODE, inflight: [] });
  assert.equal(seen[0].auth, 'Bearer tok');
});

test('maxTasks reads AGENT_MANAGER_NODE_MAX_TASKS: whole numbers 1 to 8 count, anything else is 1', () => {
  for (const [raw, want] of [['2', 2], ['8', 8], ['1', 1], [' 3 ', 3], ['08', 8], ['0', 1], ['-1', 1], ['1.5', 1], ['2.0', 1], ['abc', 1], ['9', 1], [' ', 1], ['', 1]]) {
    assert.equal(maxTasks({ AGENT_MANAGER_NODE_MAX_TASKS: raw }), want, JSON.stringify(raw));
  }
  assert.equal(maxTasks({}), 1, 'unset');
  assert.equal(maxTasks(undefined), 1, 'no env');
});

test('with the variable unset one held record makes the worker not free and zero held keeps it free', (t) => {
  const { env, pipelineDir } = setup(t);
  assert.equal(buildDaemonDeps(env).isWorkerFree(), true, 'zero held');
  put(pipelineDir, 'adhoc', 't1', { leasedTo: NODE });
  assert.equal(buildDaemonDeps(env).isWorkerFree(), false, 'one held');
});

test('with AGENT_MANAGER_NODE_MAX_TASKS=2: zero held is free, one held is free, two held is not', (t) => {
  const { env, pipelineDir } = setup(t, { AGENT_MANAGER_NODE_MAX_TASKS: '2' });
  assert.equal(buildDaemonDeps(env).isWorkerFree(), true, 'zero');
  put(pipelineDir, 'adhoc', 't1', { leasedTo: NODE });
  assert.equal(buildDaemonDeps(env).isWorkerFree(), true, 'one');
  put(pipelineDir, 'pending', 't2', { leasedTo: NODE });
  assert.equal(buildDaemonDeps(env).isWorkerFree(), false, 'two');
});

test('a finished draft only in queue/node-review stays held: it is no dead duplicate, and its id stays in flight so the lease is renewed', (t) => {
  const { env, pipelineDir } = setup(t);
  put(pipelineDir, 'node-review', 'r1', { leasedTo: NODE });
  const entry = require('./node-pull-entry.js');
  assert.equal(entry.isDeadDuplicate(pipelineDir, 'node-review', 'r1.json'), false);
  assert.deepEqual(countHeldTasks(pipelineDir, NODE), { held_total: 1, held_counted: 1, duplicates_ignored: 0 });
  assert.deepEqual(entry.inFlightTaskIds(pipelineDir), ['r1']);
  assert.equal(buildDaemonDeps(env).isWorkerFree(), false, 'the default limit is 1');
});

test('a node holding AGENT_MANAGER_NODE_MAX_TASKS drafts in queue/node-review claims nothing new until one leaves', (t) => {
  const { env, pipelineDir } = setup(t, { AGENT_MANAGER_NODE_MAX_TASKS: '2' });
  put(pipelineDir, 'node-review', 'r1', { leasedTo: NODE });
  assert.equal(buildDaemonDeps(env).isWorkerFree(), true, 'one of two');
  put(pipelineDir, 'node-review', 'r2', { leasedTo: NODE });
  assert.equal(buildDaemonDeps(env).isWorkerFree(), false, 'two of two');
  fs.rmSync(path.join(pipelineDir, 'queue', 'node-review', 'r1.json'));
  assert.equal(buildDaemonDeps(env).isWorkerFree(), true, 'one left the folder');
});

test('held records add up across adhoc, pending and a drafting worker folder', (t) => {
  const { env, pipelineDir } = setup(t);
  put(pipelineDir, 'adhoc', 'a1', { leasedTo: NODE });
  put(pipelineDir, path.join('drafting', 'worker-a'), 'd1', { leasedTo: NODE });
  const { held_counted, held_total, duplicates_ignored } = countHeldTasks(pipelineDir, NODE);
  assert.equal(held_counted, 2);
  assert.equal(held_total, 2);
  assert.equal(duplicates_ignored, 0);
  assert.equal(buildDaemonDeps({ ...env, AGENT_MANAGER_NODE_MAX_TASKS: '2' }).isWorkerFree(), false, 'two held with limit 2');
  assert.equal(buildDaemonDeps({ ...env, AGENT_MANAGER_NODE_MAX_TASKS: '8' }).isWorkerFree(), true, 'two held with limit 8');
});

test('records leased to another node and records with no leasedTo are not counted', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'adhoc', 'o1', { leasedTo: 'someone-else' });
  put(pipelineDir, 'pending', 'p1', {});
  put(pipelineDir, path.join('drafting', 'worker-a'), 'o2', { leasedTo: 'wok' });
  const { held_counted, held_total, duplicates_ignored } = countHeldTasks(pipelineDir, NODE);
  assert.equal(held_counted, 0);
  assert.equal(held_total, 0);
  assert.equal(duplicates_ignored, 0);
});

test('countHeldTasks skips an invalid json file and a non-json file', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'adhoc', 'ok', { leasedTo: NODE });
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'adhoc', 'bad.json'), '{ not json');
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'adhoc', 'note.txt'), JSON.stringify({ leasedTo: NODE }));
  const { held_counted, held_total, duplicates_ignored } = countHeldTasks(pipelineDir, NODE);
  assert.equal(held_counted, 1);
  assert.equal(held_total, 1);
  assert.equal(duplicates_ignored, 0);
});

test('countHeldTasks returns the exact number of held records: 0, 1 and 3', (t) => {
  const { pipelineDir } = setup(t);
  const r0 = countHeldTasks(pipelineDir, NODE);
  assert.equal(r0.held_counted, 0);
  assert.equal(r0.held_total, 0);
  assert.equal(r0.duplicates_ignored, 0);
  put(pipelineDir, 'pending', 'one', { leasedTo: NODE });
  const r1 = countHeldTasks(pipelineDir, NODE);
  assert.equal(r1.held_counted, 1);
  assert.equal(r1.held_total, 1);
  assert.equal(r1.duplicates_ignored, 0);
  put(pipelineDir, 'pending', 'two', { leasedTo: NODE });
  put(pipelineDir, path.join('drafting', 'worker-b'), 'three', { leasedTo: NODE });
  const r3 = countHeldTasks(pipelineDir, NODE);
  assert.equal(r3.held_counted, 3);
  assert.equal(r3.held_total, 3);
  assert.equal(r3.duplicates_ignored, 0);
});

test('an unset node id or pipeline dir is still not free with a high limit', (t) => {
  const { env } = setup(t, { AGENT_MANAGER_NODE_MAX_TASKS: '8' });
  const noId = { ...env }; delete noId.AGENT_MANAGER_NODE_ID;
  assert.equal(buildDaemonDeps(noId).isWorkerFree(), false);
  const noDir = { ...env }; delete noDir.AGENT_MANAGER_PIPELINE_DIR;
  assert.equal(buildDaemonDeps(noDir).isWorkerFree(), false);
});

test('the pause marker keeps the started daemon from claiming at all', async (t) => {
  const seen = await runDaemon(t, { paused: true });
  assert.equal(seen.length, 0);
});

// ---- dead duplicates: a leased adhoc/pending record whose name also sits in a sibling queue does not hold a slot ----
const { isDeadDuplicate } = require('./node-pull-entry.js');

test('countHeldTasks: a leased adhoc record with no claimedAt, whose copy in done/ or node-undeliverable/ has the same createdAt and a claimedAt, is ignored', (t) => {
  for (const dead of ['done', 'node-undeliverable']) {
    const { pipelineDir } = setup(t);
    put(pipelineDir, 'adhoc', 'd1', { leasedTo: NODE, createdAt: '2026-12-01T00:00:00.000Z' });
    put(pipelineDir, dead, 'd1', { createdAt: '2026-12-01T00:00:00.000Z', claimedAt: '2026-12-02T00:00:00.000Z' });
    assert.deepEqual(countHeldTasks(pipelineDir, NODE), { held_total: 1, held_counted: 0, duplicates_ignored: 1 }, dead);
  }
});

test('countHeldTasks: a leased adhoc record with a claimedAt later than its done/ copy is counted', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'adhoc', 'r1', { leasedTo: NODE, createdAt: '2026-12-01T00:00:00.000Z', claimedAt: '2026-12-03T00:00:00.000Z' });
  put(pipelineDir, 'done', 'r1', { createdAt: '2026-12-01T00:00:00.000Z', claimedAt: '2026-12-02T00:00:00.000Z' });
  assert.deepEqual(countHeldTasks(pipelineDir, NODE), { held_total: 1, held_counted: 1, duplicates_ignored: 0 });
});

test('countHeldTasks: a leased adhoc record with no copy in any terminal folder is counted', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'adhoc', 'n1', { leasedTo: NODE, createdAt: '2026-12-01T00:00:00.000Z' });
  assert.deepEqual(countHeldTasks(pipelineDir, NODE), { held_total: 1, held_counted: 1, duplicates_ignored: 0 });
});

test('countHeldTasks: a done/ folder with other names is not read, and a malformed file there does not throw', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'adhoc', 'x1', { leasedTo: NODE, createdAt: '2026-12-01T00:00:00.000Z' });
  const doneDir = path.join(pipelineDir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, 'other.json'), '{ not json');
  const orig = fs.readFileSync;
  const reads = [];
  t.mock.method(fs, 'readFileSync', (...args) => { reads.push(String(args[0])); return orig(...args); });
  assert.deepEqual(countHeldTasks(pipelineDir, NODE), { held_total: 1, held_counted: 1, duplicates_ignored: 0 });
  assert.equal(reads.some((p) => p.endsWith(path.join('done', 'other.json'))), false);
});

for (const sib of ['needs-clarification', 'blocked', 'node-sent', 'node-refused', 'node-outbox']) {
  test(`a leased adhoc record also present in ${sib} is a dead duplicate and is not counted`, (t) => {
    const { env, pipelineDir } = setup(t);
    put(pipelineDir, 'adhoc', 'dup', { leasedTo: NODE });
    put(pipelineDir, sib, 'dup', {});
    assert.deepEqual(countHeldTasks(pipelineDir, NODE), { held_total: 1, held_counted: 0, duplicates_ignored: 1 });
    assert.equal(buildDaemonDeps(env).isWorkerFree(), true, 'a dead duplicate holds no slot');
  });
}

test('a leased pending record also present in node-sent is not counted', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'pending', 'dup', { leasedTo: NODE });
  put(pipelineDir, 'node-sent', 'dup', {});
  assert.deepEqual(countHeldTasks(pipelineDir, NODE), { held_total: 1, held_counted: 0, duplicates_ignored: 1 });
});

test('the real timestamp fields decide a requeue: a later claimedAt than the terminal copy is a NEWER attempt and counts; equal or earlier is a dead duplicate', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'blocked', 'a', { claimedAt: '2026-12-01T10:00:00.000Z' });
  put(pipelineDir, 'adhoc', 'a', { leasedTo: NODE, claimedAt: '2026-12-01T11:00:00.000Z' });
  put(pipelineDir, 'blocked', 'b', { claimedAt: '2026-12-01T10:00:00.000Z' });
  put(pipelineDir, 'adhoc', 'b', { leasedTo: NODE, claimedAt: '2026-12-01T10:00:00.000Z' });
  put(pipelineDir, 'blocked', 'c', { claimedAt: '2026-12-01T10:00:00.000Z' });
  put(pipelineDir, 'pending', 'c', { leasedTo: NODE, claimedAt: '2026-12-01T09:00:00.000Z' });
  assert.deepEqual(countHeldTasks(pipelineDir, NODE), { held_total: 3, held_counted: 1, duplicates_ignored: 2 });
});

test('without claimedAt on both sides createdAt decides, and fields that cannot be compared leave the record a dead duplicate', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'blocked', 'same', { createdAt: '2026-11-25T04:09:36.121Z' });
  put(pipelineDir, 'adhoc', 'same', { leasedTo: NODE, createdAt: '2026-11-25T04:09:36.121Z' });
  put(pipelineDir, 'blocked', 'later', { createdAt: '2026-11-25T04:09:36.121Z' });
  put(pipelineDir, 'adhoc', 'later', { leasedTo: NODE, createdAt: '2026-11-26T04:09:36.121Z' });
  put(pipelineDir, 'blocked', 'mixed', { createdAt: '2026-11-25T04:09:36.121Z' });
  put(pipelineDir, 'adhoc', 'mixed', { leasedTo: NODE, claimedAt: '2026-12-02T04:09:36.121Z' });
  put(pipelineDir, 'blocked', 'bare', {});
  put(pipelineDir, 'adhoc', 'bare', { leasedTo: NODE });
  assert.deepEqual(countHeldTasks(pipelineDir, NODE), { held_total: 4, held_counted: 1, duplicates_ignored: 3 });
});

test('a drafting record is never a dead duplicate, even with the same name in a terminal queue; the newest terminal copy among several is the one compared', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'blocked', 'd', { claimedAt: '2026-12-01T10:00:00.000Z' });
  put(pipelineDir, 'drafting/worker-cloud', 'd', { leasedTo: NODE, claimedAt: '2026-12-01T10:00:00.000Z' });
  put(pipelineDir, 'blocked', 'm', { claimedAt: '2026-12-01T12:00:00.000Z' }); // blocked is read before node-sent, so the newest copy must win over a later-read older one
  put(pipelineDir, 'node-sent', 'm', { claimedAt: '2026-12-01T08:00:00.000Z' });
  put(pipelineDir, 'adhoc', 'm', { leasedTo: NODE, claimedAt: '2026-12-01T11:00:00.000Z' });
  assert.deepEqual(countHeldTasks(pipelineDir, NODE), { held_total: 2, held_counted: 1, duplicates_ignored: 1 });
});

test('grimm-shaped queue: many stale copies and a few live drafts leave the worker free below the limit', (t) => {
  const { env, pipelineDir } = setup(t, { AGENT_MANAGER_NODE_MAX_TASKS: '8' });
  for (let i = 0; i < 30; i += 1) {
    put(pipelineDir, 'blocked', `stale${i}`, { claimedAt: '2026-11-25T04:11:52.217Z', createdAt: '2026-11-25T04:09:36.121Z' });
    put(pipelineDir, 'adhoc', `stale${i}`, { leasedTo: NODE, createdAt: '2026-11-25T04:09:36.121Z' });
  }
  for (let i = 0; i < 7; i += 1) put(pipelineDir, 'drafting/worker-cloud', `live${i}`, { leasedTo: NODE, claimedAt: '2026-12-02T14:00:00.000Z' });
  assert.deepEqual(countHeldTasks(pipelineDir, NODE), { held_total: 37, held_counted: 7, duplicates_ignored: 30 });
  assert.equal(buildDaemonDeps(env).isWorkerFree(), true);
  put(pipelineDir, 'drafting/worker-cloud', 'live7', { leasedTo: NODE });
  assert.equal(buildDaemonDeps(env).isWorkerFree(), false, 'the eighth live record fills the limit');
});

test('a same-named done copy with no timestamps on either side makes the adhoc record a duplicate (not a newer attempt)', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'adhoc', 'dup', { leasedTo: NODE });
  put(pipelineDir, 'done', 'dup', {});
  const { held_counted, duplicates_ignored } = countHeldTasks(pipelineDir, NODE);
  assert.equal(held_counted, 0);
  assert.equal(duplicates_ignored, 1);
});

test('a leased drafting record with a same-named needs-clarification file still counts', (t) => {
  const { env, pipelineDir } = setup(t);
  put(pipelineDir, path.join('drafting', 'worker-x'), 'dup', { leasedTo: NODE });
  put(pipelineDir, 'needs-clarification', 'dup', {});
  const { held_counted, duplicates_ignored } = countHeldTasks(pipelineDir, NODE);
  assert.equal(held_counted, 1);
  assert.equal(duplicates_ignored, 0);
  assert.equal(buildDaemonDeps(env).isWorkerFree(), false);
});

test('a different name in needs-clarification does not make a leased adhoc record dead', (t) => {
  const { pipelineDir } = setup(t);
  put(pipelineDir, 'adhoc', 'a1', { leasedTo: NODE });
  put(pipelineDir, 'needs-clarification', 'b1', {});
  const { held_counted, duplicates_ignored } = countHeldTasks(pipelineDir, NODE);
  assert.equal(held_counted, 1);
  assert.equal(duplicates_ignored, 0);
});

test('three dead duplicates do not hold slots: with limit 3 the worker is free', (t) => {
  const { env, pipelineDir } = setup(t, { AGENT_MANAGER_NODE_MAX_TASKS: '3' });
  const siblings = ['needs-clarification', 'blocked', 'node-sent'];
  for (let i = 0; i < 3; i += 1) {
    put(pipelineDir, 'adhoc', 'dup' + i, { leasedTo: NODE });
    put(pipelineDir, siblings[i], 'dup' + i, {});
  }
  assert.deepEqual(countHeldTasks(pipelineDir, NODE), { held_total: 3, held_counted: 0, duplicates_ignored: 3 });
  assert.equal(buildDaemonDeps(env).isWorkerFree(), true, 'three dead duplicates hold no slot, so a limit of 3 leaves the worker free');
});

test('isDeadDuplicate: exact names in a sibling are dead; drafting, prefixes, other queues and missing directories are not', (t) => {
  const { pipelineDir } = setup(t);
  assert.equal(isDeadDuplicate(pipelineDir, 'adhoc', 'x.json'), false, 'no sibling files yet');
  put(pipelineDir, 'blocked', 'x', {});
  assert.equal(isDeadDuplicate(pipelineDir, 'adhoc', 'x.json'), true, 'exact name in blocked');
  assert.equal(isDeadDuplicate(pipelineDir, 'adhoc', 'x'), false, 'prefix or shorter name is not the same file');
  assert.equal(isDeadDuplicate(pipelineDir, path.join('drafting', 'worker-x'), 'x.json'), false, 'drafting is never dead');
  put(pipelineDir, 'done', 'y', {});
  assert.equal(isDeadDuplicate(pipelineDir, 'adhoc', 'y.json'), false, 'done is not a dead-duplicate directory');
});

// --- FF: the claim request carries the node's held task ids ---

test('heldTaskIds lists the ids of adhoc, pending, drafting and the terminal folders, each once, in that order, and ignores non-json files and missing folders', () => {
  const { heldTaskIds } = require('./node-pull-entry.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-ids-'));
  const q = path.join(dir, 'queue');
  const put = (sub, name) => { fs.mkdirSync(path.join(q, sub), { recursive: true }); fs.writeFileSync(path.join(q, sub, name), '{}'); };
  put('adhoc', 'a1.json'); put('pending', 'p1.json'); put('adhoc', 'dup.json'); put('blocked', 'dup.json'); put(path.join('drafting', 'worker-cloud4'), 'd1.json');
  put('node-sent', 's1.json'); put('node-outbox', 'o1.json'); put('node-refused', 'r1.json'); put('needs-clarification', 'n1.json'); put('blocked', 'notes.txt');
  const ids = heldTaskIds(dir);
  assert.deepEqual([...ids].sort(), ['a1', 'd1', 'dup', 'n1', 'o1', 'p1', 'r1', 's1']);
  assert.equal(ids.filter((x) => x === 'dup').length, 1);
  assert.ok(ids.indexOf('a1') < ids.indexOf('s1') && ids.indexOf('d1') < ids.indexOf('s1'), 'queue folders come before the terminal ones');
  assert.deepEqual(heldTaskIds(path.join(dir, 'nowhere')), []);
});

test('heldTaskIds stops at the limit', () => {
  const { heldTaskIds } = require('./node-pull-entry.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-limit-'));
  fs.mkdirSync(path.join(dir, 'queue', 'adhoc'), { recursive: true });
  for (let i = 0; i < 12; i += 1) fs.writeFileSync(path.join(dir, 'queue', 'adhoc', `t${i}.json`), '{}');
  assert.equal(heldTaskIds(dir, 5).length, 5);
  assert.equal(heldTaskIds(dir).length, 12);
});

test('buildDaemonDeps wires heldIds to the node pipeline dir', () => {
  const { buildDaemonDeps } = require('./node-pull-entry.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-deps-'));
  fs.mkdirSync(path.join(dir, 'queue', 'pending'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'pending', 'x1.json'), '{}');
  assert.deepEqual(buildDaemonDeps({ AGENT_MANAGER_PIPELINE_DIR: dir }).heldIds(), ['x1']);
});

// --- FF-2 of 'Dispatch claims never leak': what the node has in flight and what it ended as blocked ---

test('inFlightTaskIds lists adhoc, pending, drafting/* and node-outbox each once and leaves blocked, sent, refused and clarification out', () => {
  const { inFlightTaskIds } = require('./node-pull-entry.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inflight-ids-'));
  const q = path.join(dir, 'queue');
  const put = (sub, name) => { fs.mkdirSync(path.join(q, sub), { recursive: true }); fs.writeFileSync(path.join(q, sub, name), '{}'); };
  put('adhoc', 'a1.json'); put('pending', 'p1.json'); put('adhoc', 'dup.json'); put('node-outbox', 'dup.json'); put(path.join('drafting', 'worker-cloud'), 'd1.json'); put('node-outbox', 'o1.json');
  put('blocked', 'b1.json'); put('node-sent', 's1.json'); put('node-refused', 'r1.json'); put('needs-clarification', 'n1.json'); put('adhoc', 'notes.txt');
  assert.deepEqual([...inFlightTaskIds(dir)].sort(), ['a1', 'd1', 'dup', 'o1', 'p1']);
  assert.deepEqual(inFlightTaskIds(path.join(dir, 'nowhere')), []);
  assert.equal(inFlightTaskIds(dir, 2).length, 2, 'the limit caps the list');
});

test('blockedTaskIds lists queue/blocked newest first, ignores non-json files, honours the limit and survives a missing folder', () => {
  const { blockedTaskIds } = require('./node-pull-entry.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocked-ids-'));
  const b = path.join(dir, 'queue', 'blocked');
  fs.mkdirSync(b, { recursive: true });
  const put = (name, mtimeSec) => { const p = path.join(b, name); fs.writeFileSync(p, '{}'); fs.utimesSync(p, mtimeSec, mtimeSec); };
  put('old.json', 1000); put('new.json', 3000); put('mid.json', 2000); put('notes.txt', 4000);
  assert.deepEqual(blockedTaskIds(dir), ['new', 'mid', 'old']);
  assert.deepEqual(blockedTaskIds(dir, 2), ['new', 'mid']);
  assert.deepEqual(blockedTaskIds(path.join(dir, 'nowhere')), []);
});

test('buildDaemonDeps wires inFlightIds and blockedIds to the node pipeline dir', (t) => {
  const { env, pipelineDir } = setup(t);
  put(pipelineDir, 'pending', 'p1', {}); put(pipelineDir, 'blocked', 'b1', {}); put(pipelineDir, 'node-outbox', 'o1', {});
  const deps = buildDaemonDeps(env);
  assert.deepEqual([...deps.inFlightIds()].sort(), ['o1', 'p1']);
  assert.deepEqual(deps.blockedIds(), ['b1']);
});
