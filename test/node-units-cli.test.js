'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, '..', 'src', 'node-units-cli.js');
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

const VALUES = {
  NODE_NAME: 'test-node',
  CODE_URL: 'https://example.invalid/code.git',
  REPO_DIR: '/tmp/repo-under-test',
  ENV_FILE: '/tmp/env-under-test',
};

// Each case gets its own temp root: values.json sits beside dest/, so the values file is never part of the destination.
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-units-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const values = path.join(root, 'values.json');
  fs.writeFileSync(values, JSON.stringify(VALUES));
  return { dest: path.join(root, 'dest'), values };
}

function cli(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

// Map of relative file path to content for every regular file under dir. A missing dir is an empty map.
function snapshot(dir) {
  const out = {};
  const walk = (current) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  return out;
}

test('install --yes then diff shows zero differences', (t) => {
  const { dest, values } = setup(t);
  const inst = cli(['install', '--values', values, '--dest', dest, '--yes']);
  assert.strictEqual(inst.code, 0, inst.stderr);
  const diff = cli(['diff', '--values', values, '--dest', dest]);
  assert.strictEqual(diff.code, 0, diff.stderr);
  assert.strictEqual(diff.stdout.trim(), 'no differences');
});

test('install without --yes leaves the destination unchanged', (t) => {
  const { dest, values } = setup(t);
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'am-node-heartbeat.service'), 'old content\n');
  const before = snapshot(dest);
  const inst = cli(['install', '--values', values, '--dest', dest]);
  assert.strictEqual(inst.code, 0, inst.stderr);
  assert.match(inst.stdout, /nothing written/);
  assert.deepStrictEqual(snapshot(dest), before);
});

test('diff leaves the destination file tree unchanged', (t) => {
  const { dest, values } = setup(t);
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'am-node-heartbeat.service'), 'old content\n');
  const before = snapshot(dest);
  const diff = cli(['diff', '--values', values, '--dest', dest]);
  assert.strictEqual(diff.code, 0, diff.stderr);
  assert.deepStrictEqual(snapshot(dest), before);
});

test('install --yes copies an existing file to .prev before overwriting it', (t) => {
  const { dest, values } = setup(t);
  fs.mkdirSync(dest, { recursive: true });
  const target = path.join(dest, 'am-node-heartbeat.service');
  fs.writeFileSync(target, 'old content\n');
  const inst = cli(['install', '--values', values, '--dest', dest, '--yes']);
  assert.strictEqual(inst.code, 0, inst.stderr);
  assert.strictEqual(fs.readFileSync(`${target}.prev`, 'utf8'), 'old content\n');
  assert.notStrictEqual(fs.readFileSync(target, 'utf8'), 'old content\n');
});

test('install --yes against an unreadable destination exits non-zero and writes nothing', { skip: IS_ROOT ? 'root ignores file permission bits' : false }, (t) => {
  const { dest, values } = setup(t);
  fs.mkdirSync(dest, { recursive: true });
  const target = path.join(dest, 'am-node-heartbeat.service');
  fs.writeFileSync(target, 'old content\n');
  const before = snapshot(dest);
  fs.chmodSync(target, 0o000);
  const inst = cli(['install', '--values', values, '--dest', dest, '--yes']);
  fs.chmodSync(target, 0o644);
  assert.notStrictEqual(inst.code, 0);
  assert.match(inst.stderr, /node-units-cli:/);
  assert.strictEqual(fs.existsSync(`${target}.prev`), false);
  assert.deepStrictEqual(snapshot(dest), before);
});
