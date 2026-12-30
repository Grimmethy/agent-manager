'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('../bin/agent-manager');

const BASE = 'http://dashboard.test';

function tmpPipeline() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'reopen-cli-'));
}

function writeLedger(dir, text) {
  fs.mkdirSync(path.join(dir, 'instances'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'instances', 'closures.jsonl'), text);
}

const closureRow = (taskId) =>
  JSON.stringify({ taskId, reason: 'r', evidence: 'e', timestamp: new Date().toISOString(), mode: 'on' });

// Fake dashboard: the lookup answers _foundState 'blocked'; every other call answers ok.
function fakeFetch(calls) {
  return async (url, opts = {}) => {
    calls.push(`${opts.method || 'GET'} ${url}`);
    if (url.includes('/api/task-anywhere/')) {
      return { ok: true, status: 200, json: async () => ({ _foundState: 'blocked' }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

function capture() {
  const out = [];
  const errs = [];
  return { out, errs, deps: { out: (m) => out.push(m), errOut: (m) => errs.push(m) } };
}

test('an unknown subcommand is rejected with exit 2 and a usage message', async () => {
  const dir = tmpPipeline();
  const cap = capture();
  const code = await run(['nope'], { AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_DASHBOARD_URL: BASE }, { ...cap.deps, fetch: fakeFetch([]) });
  assert.strictEqual(code, 2);
  assert.ok(cap.errs.some((m) => m.includes('usage: agent-manager reopen')));
});

test('reopen looks up the state, then requeues the taskId of the last ledger line', async () => {
  const dir = tmpPipeline();
  writeLedger(dir, `${closureRow('T1')}\n${closureRow('T2')}\n`);
  const calls = [];
  const cap = capture();
  const code = await run(['reopen'], { AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_DASHBOARD_URL: BASE }, { ...cap.deps, fetch: fakeFetch(calls) });
  assert.strictEqual(code, 0);
  assert.deepStrictEqual(calls, [
    `GET ${BASE}/api/task-anywhere/T2`,
    `POST ${BASE}/api/task/blocked/T2/requeue`,
  ]);
  assert.ok(cap.out.some((m) => m.includes('reopened T2')));
});

test('a missing ledger exits 1 with a message on stderr and makes no dashboard call', async () => {
  const dir = tmpPipeline();
  const calls = [];
  const cap = capture();
  const code = await run(['reopen'], { AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_DASHBOARD_URL: BASE }, { ...cap.deps, fetch: fakeFetch(calls) });
  assert.strictEqual(code, 1);
  assert.ok(cap.errs.some((m) => m.includes('missing or unreadable')));
  assert.strictEqual(calls.length, 0);
});

test('a last ledger line that is not valid JSON exits 1 with a message on stderr and makes no dashboard call', async () => {
  const dir = tmpPipeline();
  writeLedger(dir, 'not json\n');
  const calls = [];
  const cap = capture();
  const code = await run(['reopen'], { AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_DASHBOARD_URL: BASE }, { ...cap.deps, fetch: fakeFetch(calls) });
  assert.strictEqual(code, 1);
  assert.ok(cap.errs.some((m) => m.includes('not valid JSON')));
  assert.strictEqual(calls.length, 0);
});

test('a failed state lookup exits 1 and never posts the requeue', async () => {
  const dir = tmpPipeline();
  writeLedger(dir, `${closureRow('T1')}\n`);
  const calls = [];
  const failing = async (url, opts = {}) => {
    calls.push(`${opts.method || 'GET'} ${url}`);
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const cap = capture();
  const code = await run(['reopen'], { AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_DASHBOARD_URL: BASE }, { ...cap.deps, fetch: failing });
  assert.strictEqual(code, 1);
  assert.deepStrictEqual(calls, [`GET ${BASE}/api/task-anywhere/T1`]);
  assert.ok(cap.errs.some((m) => m.includes('state lookup')));
});
