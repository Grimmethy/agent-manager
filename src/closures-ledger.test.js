'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('./closures-ledger');

const MODE_VAR = 'AGENT_MANAGER_CLOSE_EXISTING';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'closures-ledger-'));
}

function ledgerFile(dir) {
  return path.join(dir, 'instances', 'closures.jsonl');
}

function writeLedger(dir, text) {
  fs.mkdirSync(path.join(dir, 'instances'), { recursive: true });
  fs.writeFileSync(ledgerFile(dir), text);
}

function readRows(dir) {
  return fs
    .readFileSync(ledgerFile(dir), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l));
}

// Runs fn with AGENT_MANAGER_CLOSE_EXISTING set to value (or unset), then restores it.
async function withEnv(value, fn) {
  const prev = process.env[MODE_VAR];
  if (value === undefined) delete process.env[MODE_VAR];
  else process.env[MODE_VAR] = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env[MODE_VAR];
    else process.env[MODE_VAR] = prev;
  }
}

test('getMode returns on, dry-run and off as set by the env var', async () => {
  for (const v of ['on', 'dry-run', 'off']) {
    assert.strictEqual(await withEnv(v, () => L.getMode()), v);
  }
});

test('getMode falls back to off when unset or unknown', async () => {
  assert.strictEqual(await withEnv(undefined, () => L.getMode()), 'off');
  assert.strictEqual(await withEnv('maybe', () => L.getMode()), 'off');
});

test('appendClosure in on mode writes a valid closure row', async () => {
  const dir = tmpDir();
  const ok = await withEnv('on', () =>
    L.appendClosure(dir, { taskId: 'T1', reason: 'dup', evidence: 'ev' })
  );
  assert.strictEqual(ok, true);
  const rows = readRows(dir);
  assert.strictEqual(rows.length, 1);
  const row = rows[0];
  assert.strictEqual(row.taskId, 'T1');
  assert.strictEqual(row.reason, 'dup');
  assert.strictEqual(row.evidence, 'ev');
  assert.match(row.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.strictEqual(row.mode, 'on');
});

test('dry-run and off modes write no closure row', async () => {
  for (const v of ['dry-run', 'off']) {
    const dir = tmpDir();
    const ok = await withEnv(v, () =>
      L.appendClosure(dir, { taskId: 'T1', reason: 'r', evidence: 'e' })
    );
    assert.strictEqual(ok, true);
    assert.strictEqual(fs.existsSync(ledgerFile(dir)), false, `mode ${v} wrote a row`);
  }
});

test('reader rejects a closure row whose mode is outside the enum', async () => {
  const dir = tmpDir();
  writeLedger(dir, JSON.stringify({ taskId: 'T1', reason: 'r', evidence: 'e', timestamp: new Date().toISOString(), mode: 'maybe' }) + '\n');
  const res = L.readLastClosure(dir);
  assert.ok(res.error, 'expected an error for mode maybe');
  assert.match(res.error, /invalid mode/);
});

test('appendHistoryEvent appends a history line that reads back', () => {
  const dir = tmpDir();
  assert.strictEqual(L.appendHistoryEvent(dir, { taskId: 'T2', evidence: 'ev' }), true);
  const rows = readRows(dir);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].type, 'history');
  assert.strictEqual(rows[0].taskId, 'T2');
  assert.strictEqual(rows[0].evidence, 'ev');
  assert.match(rows[0].timestamp, /^\d{4}-\d{2}-\d{2}T/);
});

test('reopen requeues the taskId of the last closure row, skipping history', async () => {
  const dir = tmpDir();
  await withEnv('on', () => {
    L.appendClosure(dir, { taskId: 'T1', reason: 'r', evidence: 'e' });
    L.appendClosure(dir, { taskId: 'T2', reason: 'r', evidence: 'e' });
  });
  L.appendHistoryEvent(dir, { taskId: 'T3', evidence: 'ev' });
  const calls = [];
  const res = await L.reopen(dir, { requeue: async (id) => { calls.push(id); } });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(calls, ['T2']);
});

test('reopen on an empty ledger reports an error and does not requeue', async () => {
  const dir = tmpDir();
  writeLedger(dir, '');
  const calls = [];
  const res = await L.reopen(dir, { requeue: async (id) => { calls.push(id); } });
  assert.strictEqual(res.ok, false);
  assert.ok(res.error);
  assert.strictEqual(calls.length, 0);
});

test('reopen reports an invalid JSON last line without requeueing', async () => {
  const dir = tmpDir();
  writeLedger(dir, 'not json\n');
  const calls = [];
  const res = await L.reopen(dir, { requeue: async (id) => { calls.push(id); } });
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /not valid JSON/);
  assert.strictEqual(calls.length, 0);
});

test('reopen reports a requeue failure', async () => {
  const dir = tmpDir();
  await withEnv('on', () => L.appendClosure(dir, { taskId: 'T1', reason: 'r', evidence: 'e' }));
  const res = await L.reopen(dir, { requeue: async () => { throw new Error('boom'); } });
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /boom/);
});

test('runCli reopen exits 0 and prints the reopened taskId', async () => {
  const dir = tmpDir();
  await withEnv('on', () => L.appendClosure(dir, { taskId: 'T9', reason: 'r', evidence: 'e' }));
  const out = [];
  const code = await L.runCli(['reopen'], {
    pipelineDir: dir,
    requeue: async () => {},
    out: (m) => out.push(m),
    errOut: () => {},
  });
  assert.strictEqual(code, 0);
  assert.ok(out.some((m) => m.includes('reopened T9')));
});

test('runCli rejects an unknown subcommand and a missing requeue route', async () => {
  const dir = tmpDir();
  const errs = [];
  const quiet = { out: () => {}, errOut: (m) => errs.push(m) };
  assert.strictEqual(await L.runCli(['nope'], { pipelineDir: dir, requeue: async () => {}, ...quiet }), 2);
  assert.strictEqual(await L.runCli(['reopen'], { pipelineDir: dir, ...quiet }), 2);
  assert.ok(errs.length >= 2);
});
