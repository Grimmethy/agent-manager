'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { queryProperty, MASK } = require('./prod-property-read.js');

const MODULE = path.join(__dirname, 'prod-property-read.js');
const ENV = { AGENT_MANAGER_PROD_READ_MAX_ROWS: '5' };
const FAKE_ROW = {
  id: 'P-1',
  county: 'Test',
  owner_name: 'Jane Testowner',
  mailing_address: '1 Fake St',
  phone: '555-0100',
  email: 'jane@example.test',
  assessed_value: 100000,
};

function tmpLogDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'prod-read-test-'));
}

function fakeSource(rows) {
  return { fetch: (op, args) => { fake.calls.push({ op, args }); return rows; } };
}
const fake = { calls: [] };

function readLog(dir) {
  const f = path.join(dir, 'prod-read-audit.log');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('refuses a missing taskId before any read', () => {
  fake.calls = [];
  const dir = tmpLogDir();
  const r = queryProperty({ caller: 'w', op: 'property-by-id', id: 'P-1', limit: 1, source: fakeSource([FAKE_ROW]), logDir: dir, env: ENV });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(fake.calls.length, 0);
  assert.strictEqual(readLog(dir)[0].outcome, 'refused');
});

test('masks owner_name, mailing_address, phone and email by default', () => {
  const dir = tmpLogDir();
  const r = queryProperty({ taskId: 'T1', caller: 'w', op: 'property-by-id', id: 'P-1', limit: 1, source: fakeSource([FAKE_ROW]), logDir: dir, env: ENV });
  assert.strictEqual(r.ok, true);
  const row = r.rows[0];
  for (const f of ['owner_name', 'mailing_address', 'phone', 'email']) assert.strictEqual(row[f], MASK);
  assert.strictEqual(row.assessed_value, 100000);
});

test('unmask without a reason is refused', () => {
  fake.calls = [];
  const dir = tmpLogDir();
  const r = queryProperty({ taskId: 'T1', caller: 'w', op: 'property-by-id', id: 'P-1', limit: 1, unmask: true, source: fakeSource([FAKE_ROW]), logDir: dir, env: ENV });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(fake.calls.length, 0);
});

test('a reason containing a masked value is refused', () => {
  const dir = tmpLogDir();
  const r = queryProperty({ taskId: 'T1', caller: 'w', op: 'property-by-id', id: 'P-1', limit: 1, unmask: true, reason: 'check jane@example.test', source: fakeSource([FAKE_ROW]), logDir: dir, env: ENV });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(readLog(dir)[0].outcome, 'refused');
});

test('rows over the limit set truncated and are cut to the limit', () => {
  const dir = tmpLogDir();
  const rows = [FAKE_ROW, { ...FAKE_ROW, id: 'P-2' }, { ...FAKE_ROW, id: 'P-3' }];
  const r = queryProperty({ taskId: 'T1', caller: 'w', op: 'county-source', id: 'P-1', limit: 2, source: fakeSource(rows), logDir: dir, env: ENV });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.truncated, true);
  assert.strictEqual(r.rows.length, 2);
});

test('a limit above the configured ceiling is refused', () => {
  const dir = tmpLogDir();
  const r = queryProperty({ taskId: 'T1', caller: 'w', op: 'county-source', id: 'P-1', limit: 6, source: fakeSource([]), logDir: dir, env: ENV });
  assert.strictEqual(r.ok, false);
});

test('an unset ceiling refuses every read', () => {
  const dir = tmpLogDir();
  const r = queryProperty({ taskId: 'T1', caller: 'w', op: 'property-by-id', id: 'P-1', limit: 1, source: fakeSource([FAKE_ROW]), logDir: dir, env: {} });
  assert.strictEqual(r.ok, false);
});

test('a log write failure returns an error and no data', () => {
  const base = tmpLogDir();
  const blocker = path.join(base, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  const r = queryProperty({ taskId: 'T1', caller: 'w', op: 'property-by-id', id: 'P-1', limit: 1, source: fakeSource([FAKE_ROW]), logDir: blocker, env: ENV });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.rows, undefined);
  assert.match(r.error, /audit log write failed/);
});

test('each call writes exactly one log line with task id and caller', () => {
  const dir = tmpLogDir();
  queryProperty({ taskId: 'TASK-9', caller: 'worker-x', op: 'mapping-check', id: 'P-1', limit: 1, source: fakeSource([FAKE_ROW]), logDir: dir, env: ENV });
  const lines = readLog(dir);
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(lines[0].taskId, 'TASK-9');
  assert.strictEqual(lines[0].caller, 'worker-x');
  assert.ok(!JSON.stringify(lines[0]).includes('Jane'));
});

test('no timer, poll or retry loop in the module', () => {
  assert.doesNotMatch(fs.readFileSync(MODULE, 'utf8'), /setInterval|setTimeout|while\s*\(\s*true/);
});

test('CLI: unmask without --reason exits non-zero', () => {
  const dir = tmpLogDir();
  const r = spawnSync(process.execPath, [MODULE, 'property-by-id', '--task', 'T1', '--caller', 'w', '--id', 'P-1', '--limit', '1', '--unmask'], {
    env: { ...process.env, ...ENV, AGENT_MANAGER_INSTANCES_DIR: dir },
    encoding: 'utf8',
  });
  assert.notStrictEqual(r.status, 0);
});
