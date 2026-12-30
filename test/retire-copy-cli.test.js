'use strict';
// Tests for src/retire-copy-cli.js. Each case builds a fixture pipeline directory in a temp folder and runs the CLI in a child process.
// The real queue is never touched. No timers, no polling.

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const CLI = path.join(REPO, 'src', 'retire-copy-cli.js');

function put(dir, rel, obj) {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj));
}

function withFixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retire-copy-cli-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

test('clean retirement of the lower-ranked pending copy prints retired JSON and exits 0', () => {
  withFixture((dir) => {
    put(dir, 'queue/pending/t1.json', { id: 't1', history: [] });
    put(dir, 'queue/drafting/lane-a/t1.json', { id: 't1', history: [] });
    const r = runCli(['--pipeline-dir', dir, '--id', 't1', '--state', 'pending']);
    assert.strictEqual(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim());
    assert.strictEqual(out.action, 'retired');
    assert.strictEqual(out.reason, null);
    assert.strictEqual(typeof out.archivePath, 'string');
    assert.strictEqual(fs.existsSync(path.join(dir, 'queue/pending/t1.json')), false);
  });
});

test('refused copy (the kept one) prints skipped JSON with a reason and still exits 0', () => {
  withFixture((dir) => {
    put(dir, 'queue/pending/t1.json', { id: 't1', history: [] });
    put(dir, 'queue/drafting/lane-a/t1.json', { id: 't1', history: [] });
    const r = runCli(['--pipeline-dir', dir, '--id', 't1', '--state', 'drafting', '--lane', 'lane-a']);
    assert.strictEqual(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim());
    assert.strictEqual(out.action, 'skipped');
    assert.strictEqual(out.reason, 'is-kept');
    assert.strictEqual(out.archivePath, null);
    assert.strictEqual(fs.existsSync(path.join(dir, 'queue/drafting/lane-a/t1.json')), true);
  });
});

test('two same-state copies in different lanes: retiring lane-a returns retired and exits 0', () => {
  withFixture((dir) => {
    put(dir, 'queue/drafting/lane-a/t1.json', { id: 't1', history: [] });
    put(dir, 'queue/drafting/lane-b/t1.json', { id: 't1', history: [] });
    put(dir, 'instances/lane-a.json', { instanceId: 'lane-a', status: 'idle', currentTaskId: null });
    const r = runCli(['--pipeline-dir', dir, '--id', 't1', '--state', 'drafting', '--lane', 'lane-a']);
    assert.strictEqual(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim());
    assert.strictEqual(out.action, 'retired', r.stdout);
    assert.strictEqual(fs.existsSync(path.join(dir, 'queue/drafting/lane-b/t1.json')), true);
  });
});

test('missing --id exits 1 with a message on stderr', () => {
  withFixture((dir) => {
    const r = runCli(['--pipeline-dir', dir, '--state', 'pending']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /--pipeline-dir, --id and --state are required/);
    assert.strictEqual(r.stdout, '');
  });
});

test('a flag with no value exits 1 with a bad-argument message', () => {
  withFixture((dir) => {
    const r = runCli(['--pipeline-dir', dir, '--id']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /bad argument/);
  });
});

test('an invalid id makes retireCopy throw: exit 1 with the error on stderr', () => {
  withFixture((dir) => {
    const r = runCli(['--pipeline-dir', dir, '--id', 'a/b', '--state', 'pending']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /invalid id/);
    assert.strictEqual(r.stdout, '');
  });
});
