'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Duplicate-aware held-task counting, driven through countHeldTasks and a puller claim seam (pullOnce's injected fetch).
// Fixtures are temp directories. Assertions on held_counted / duplicates_ignored are marked todo until HUB0810 1/5 and 3/5 land:
// newestTimestamp in src/node-pull-entry.js starts its best value at NaN, so buildTerminalStamps records nothing and no duplicate is suppressed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildDaemonDeps, countHeldTasks } = require('./node-pull-entry.js');
const { pullOnce, makeState } = require('./node-pull.js');

const NODE = 'node-a';
const TODO_DEDUP = 'depends on duplicate suppression: HUB0810 1/5 (count live leased work only) and 3/5 (held fields); newestTimestamp in src/node-pull-entry.js starts best at NaN, so no terminal copy is ever recorded';
const TODO_COUNT = 'depends on held_counted / duplicates_ignored: HUB0810 1/5 (count live leased work only) and 3/5 (held fields)';

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub0810-dup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(pipelineDir, sub, name, record) {
  const dir = path.join(pipelineDir, 'queue', sub);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(record));
}

test('150 duplicates of blocked ids plus 3 real leased records: held_counted 3, duplicates_ignored 150', { todo: TODO_DEDUP }, (t) => {
  const p = makeFixture(t);
  for (let i = 0; i < 150; i += 1) {
    const rec = { id: `T-dup-${i}`, attemptAt: '2026-01-01T00:00:00Z' };
    put(p, 'adhoc', `dup-${i}.json`, { ...rec, leasedTo: NODE });
    put(p, 'blocked', `dup-${i}.json`, rec);
  }
  for (let i = 0; i < 3; i += 1) {
    put(p, 'adhoc', `real-${i}.json`, { id: `T-real-${i}`, leasedTo: NODE, attemptAt: '2026-01-02T00:00:00Z' });
  }
  const r = countHeldTasks(p, NODE);
  assert.equal(r.held_counted, 3);
  assert.equal(r.duplicates_ignored, 150);
});

test('a leased record with no other copy is counted', { todo: TODO_COUNT }, (t) => {
  const p = makeFixture(t);
  put(p, 'adhoc', 'solo.json', { id: 'T-solo', leasedTo: NODE, attemptAt: '2026-01-02T00:00:00Z' });
  const r = countHeldTasks(p, NODE);
  assert.equal(r.held_counted, 1);
  assert.equal(r.duplicates_ignored, 0);
});

test('an attempt-2 leased record in adhoc with an attempt-1 copy in blocked is counted and not moved', { todo: TODO_COUNT }, (t) => {
  const p = makeFixture(t);
  put(p, 'adhoc', 'retry.json', { id: 'T-retry', leasedTo: NODE, attemptAt: '2026-01-02T00:00:00Z' });
  put(p, 'blocked', 'retry.json', { id: 'T-retry', attemptAt: '2026-01-01T00:00:00Z' });
  const r = countHeldTasks(p, NODE);
  assert.equal(r.held_counted, 1);
  assert.equal(r.duplicates_ignored, 0);
  assert.equal(fs.existsSync(path.join(p, 'queue', 'adhoc', 'retry.json')), true);
  assert.equal(fs.existsSync(path.join(p, 'queue', 'blocked', 'retry.json')), true);
});

test('a free puller under cap 8 takes a claim through the injected fetch', async (t) => {
  const p = makeFixture(t);
  for (let i = 0; i < 3; i += 1) {
    put(p, 'adhoc', `real-${i}.json`, { id: `T-real-${i}`, leasedTo: NODE, attemptAt: '2026-01-02T00:00:00Z' });
  }
  const tokenPath = path.join(p, 'token');
  fs.writeFileSync(tokenPath, 'test-token\n');
  const env = {
    AGENT_MANAGER_NODE_MAX_TASKS: '8',
    AGENT_MANAGER_PIPELINE_DIR: p,
    AGENT_MANAGER_NODE_ID: NODE,
    AGENT_MANAGER_CLAIM_URL: 'http://registry.invalid/claim',
    AGENT_MANAGER_NODE_TOKEN_FILE: tokenPath,
    AGENT_MANAGER_STATE_DIR: p,
  };
  const deps = buildDaemonDeps(env, { ensure: () => ({ ok: true }) });
  assert.equal(deps.isWorkerFree(), true);

  const calls = [];
  const written = [];
  const fetchFake = async (url) => {
    calls.push(url);
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, task: { id: 'T-new' }, repo: { remoteUrl: 'https://example.invalid/acme/repo.git' } }),
    };
  };
  const result = await pullOnce({
    env,
    deps: {
      fetch: fetchFake,
      ensureRepo: async () => ({ ok: true }),
      writeAdhoc: (dir, rec) => {
        written.push(rec);
        return true;
      },
      log: () => {},
    },
    state: makeState(),
  });
  assert.equal(calls.length, 1);
  assert.equal(result.task.id, 'T-new');
  assert.equal(written.length, 1);
});

test('a copy waiting in queue/node-review makes an old adhoc copy a dead duplicate', () => {
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'pull-nr-'));
  require('node:fs').mkdirSync(require('node:path').join(dir, 'queue', 'node-review'), { recursive: true });
  require('node:fs').writeFileSync(require('node:path').join(dir, 'queue', 'node-review', 't-1.json'), '{}');
  require('node:assert').strictEqual(require('./node-pull-entry.js').isDeadDuplicate(dir, 'adhoc', 't-1.json'), true);
});

test('inFlightTaskIds leaves out a waiting copy of work the node already ended, and keeps a newer attempt, a lone record and an unreadable one', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const { inFlightTaskIds } = require('./node-pull-entry.js');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'inflight-dup-'));
  try {
    const put = (q, id, rec) => { fs.mkdirSync(path.join(dir, 'queue', q), { recursive: true }); fs.writeFileSync(path.join(dir, 'queue', q, `${id}.json`), typeof rec === 'string' ? rec : JSON.stringify({ id, ...rec })); };
    const old = { createdAt: '2026-12-15T10:00:00Z' };
    put('adhoc', 'was-blocked', old); put('blocked', 'was-blocked', old);
    put('pending', 'was-done', old); put('done', 'was-done', old);
    put('adhoc', 'newer', { claimedAt: '2026-12-25T10:00:00Z' }); put('blocked', 'newer', { claimedAt: '2026-12-24T10:00:00Z' });
    put('adhoc', 'lone', old);
    put('adhoc', 'unreadable', '{'); put('blocked', 'unreadable', old);
    put('drafting/worker-1', 'drafted', old); put('blocked', 'drafted', old);
    put('node-outbox', 'shipping', old); put('done', 'shipping', old);
    assert.deepEqual(inFlightTaskIds(dir).sort(), ['drafted', 'lone', 'newer', 'shipping', 'unreadable']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
