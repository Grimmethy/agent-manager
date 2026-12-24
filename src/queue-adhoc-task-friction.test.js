'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for the friction fields queue-adhoc-task.js writes at filing (kind, blocks, severity).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { queueAdhocTask, normalizeFriction } = require('./queue-adhoc-task.js');

const SCRIPT = path.join(__dirname, 'queue-adhoc-task.js');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friction-filing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const domainsPath = path.join(dir, 'task-domains.json');
  fs.writeFileSync(domainsPath, JSON.stringify({ adhoc: {} }));
  fs.writeFileSync(path.join(dir, 'pc.json'), JSON.stringify({ rawText: 'x' }));
  const adhoc = path.join(dir, 'queue', 'adhoc');
  const filed = () => (fs.existsSync(adhoc) ? fs.readdirSync(adhoc) : []);
  const env = { ...process.env, AGENT_MANAGER_REPO_ROOT: dir, AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_DOMAINS_PATH: domainsPath };
  const cli = (...extra) => spawnSync(process.execPath, [SCRIPT, '--title', 'A fix', '--prompt-context-file', path.join(dir, 'pc.json'), ...extra], { env, encoding: 'utf8' });
  return { dir, domainsPath, adhoc, env, filed, cli, target: { pipelineDir: dir, domainsPath } };
}

const base = { title: 'A fix', promptContext: { rawText: 'x' } };

test('a friction filing writes kind, blocks and severity on the record, and no priority number', (t) => {
  const f = fixture(t);
  const { filePath } = queueAdhocTask({ ...base, kind: 'friction', blocks: ['adhoc-one', ' adhoc-two ', 'adhoc-one'], severity: 'red' }, f.target);
  const record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(record.kind, 'friction');
  assert.deepEqual(record.blocks, ['adhoc-one', 'adhoc-two']);
  assert.equal(record.severity, 'red');
  assert.ok(!('priority' in record));
  assert.deepEqual(f.filed(), [path.basename(filePath)]);
});

test('a friction filing may leave out blocks and severity; another filing gets none of the three', (t) => {
  assert.deepEqual(normalizeFriction({ kind: 'friction' }), { kind: 'friction' });
  assert.deepEqual(normalizeFriction({ kind: 'friction', blocks: 'a, b', severity: 'yellow' }), { kind: 'friction', blocks: ['a', 'b'], severity: 'yellow' });
  const f = fixture(t);
  const record = JSON.parse(fs.readFileSync(queueAdhocTask(base, f.target).filePath, 'utf8'));
  assert.ok(!['kind', 'blocks', 'severity'].some((k) => k in record));
});

test('bad values are refused with the reason and nothing is written', (t) => {
  const f = fixture(t);
  const refused = [
    [{ kind: 'bug' }, /kind must be 'friction'/],
    [{ kind: '' }, /kind must be 'friction'/],
    [{ blocks: ['a'] }, /need kind 'friction'/],
    [{ severity: 'red' }, /need kind 'friction'/],
    [{ kind: 'friction', severity: 'muted' }, /severity must be one of red, orange, yellow/],
    [{ kind: 'friction', severity: '' }, /severity must be one of/],
    [{ kind: 'friction', blocks: '' }, /blocks names no task id/],
    [{ kind: 'friction', blocks: 7 }, /blocks must be an array/],
    [{ kind: 'friction', blocks: [7] }, /blocks must be an array/],
    [{ kind: 'friction', blocks: ['../x'] }, /not a plain task id/],
    [{ kind: 'friction', blocks: ['a..b'] }, /not a plain task id/],
    [{ kind: 'friction', blocks: ['a/b'] }, /not a plain task id/],
    [{ kind: 'friction', blocks: ['a\\b'] }, /not a plain task id/],
    [{ kind: 'friction', blocks: ['two words'] }, /not a plain task id/],
  ];
  for (const [extra, why] of refused) assert.throws(() => queueAdhocTask({ ...base, ...extra }, f.target), why, JSON.stringify(extra));
  assert.deepEqual(f.filed(), []);
});

test('a write that fails leaves neither the record nor a part of it', (t) => {
  const f = fixture(t);
  const real = fs.renameSync;
  t.after(() => { fs.renameSync = real; });
  fs.renameSync = () => { throw new Error('disk full'); };
  assert.throws(() => queueAdhocTask({ ...base, kind: 'friction' }, f.target), /was not filed.*disk full/);
  assert.deepEqual(f.filed(), []);
});

test('the command line passes the options, on a plain and on a scratch filing', (t) => {
  const f = fixture(t);
  execFileSync(process.execPath, [SCRIPT, '--title', 'A fix', '--prompt-context-file', path.join(f.dir, 'pc.json'), '--kind', 'friction', '--blocks', 'a,b', '--severity', 'orange'],
    { env: f.env });
  const record = JSON.parse(fs.readFileSync(path.join(f.adhoc, f.filed()[0]), 'utf8'));
  assert.deepEqual([record.kind, record.blocks, record.severity], ['friction', ['a', 'b'], 'orange']);

  const scratch = path.join(f.dir, 'scratch');
  fs.mkdirSync(scratch);
  const run = f.cli('--scratch', scratch, '--repo-root', f.dir, '--kind', 'friction', '--severity', 'yellow');
  assert.equal(run.status, 0, run.stderr);
  const dir = path.join(scratch, 'queue', 'adhoc');
  const copy = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  assert.deepEqual([copy.kind, copy.severity], ['friction', 'yellow']);
});

test('a friction flag with a missing or empty value fails the command instead of filing an ordinary task', (t) => {
  const f = fixture(t);
  for (const extra of [['--kind'], ['--kind', ''], ['--kind', 'friction', '--blocks', ''], ['--kind', 'friction', '--severity']]) {
    const run = f.cli(...extra);
    assert.equal(run.status, 1, extra.join(' '));
    assert.match(run.stderr, /queueAdhocTask:/);
  }
  assert.deepEqual(f.filed(), []);
  assert.match(f.cli('--help').stdout, /--kind friction/);
});
