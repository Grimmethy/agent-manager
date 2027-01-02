'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sandbox = require('./sandbox');

const TASKS = 'AGENT_MANAGER_SANDBOX_TASKS_MAX';
const MEMORY = 'AGENT_MANAGER_SANDBOX_MEMORY_MAX';
const savedEnv = { PATH: process.env.PATH, [TASKS]: process.env[TASKS], [MEMORY]: process.env[MEMORY] };

let root;
let workDir;
let userDir;
let bwrapFile;
let systemdRunFile;

// Fake executables are only looked up on PATH, never run.
function makeExe(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return file;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-limits-'));
  const bin = path.join(root, 'bin');
  bwrapFile = makeExe(bin, 'bwrap');
  systemdRunFile = makeExe(bin, 'systemd-run');
  workDir = path.join(root, 'work');
  userDir = path.join(root, 'user');
  fs.mkdirSync(workDir);
  process.env.PATH = bin;
  delete process.env[TASKS];
  delete process.env[MEMORY];
  sandbox.clearBwrapPathCache();
  sandbox.clearSystemdRunPathCache();
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  sandbox.clearBwrapPathCache();
  sandbox.clearSystemdRunPathCache();
  fs.rmSync(root, { recursive: true, force: true });
});

function wrap() {
  return sandbox.wrapWithSandbox('true', [], { workDir, userFilesDir: userDir });
}

// The bwrap command line exactly as it was before the limits existed, starting with the bwrap file.
function bwrapCommandLine() {
  return [bwrapFile, ...sandbox.buildBwrapArgs({ workDir, userFilesDir: userDir }), '--', 'true'];
}

function scopeLine(props) {
  return ['--user', '--scope', '--quiet', '--expand-environment=no', ...props, '--', ...bwrapCommandLine()];
}

test('both limits unset: the command is exactly today\'s bwrap command line', () => {
  const r = wrap();
  assert.deepStrictEqual(r, { available: true, command: bwrapFile, args: bwrapCommandLine().slice(1) });
});

test('TasksMax alone adds only the TasksMax property before bwrap', () => {
  process.env[TASKS] = '64';
  const r = wrap();
  assert.strictEqual(r.command, systemdRunFile);
  assert.deepStrictEqual(r.args, scopeLine(['-p', 'TasksMax=64']));
});

test('MemoryMax alone adds only the MemoryMax property before bwrap', () => {
  process.env[MEMORY] = '2G';
  const r = wrap();
  assert.strictEqual(r.command, systemdRunFile);
  assert.deepStrictEqual(r.args, scopeLine(['-p', 'MemoryMax=2G']));
});

test('both limits set put both properties before bwrap', () => {
  process.env[TASKS] = '64';
  process.env[MEMORY] = '2G';
  const r = wrap();
  assert.strictEqual(r.command, systemdRunFile);
  assert.deepStrictEqual(r.args, scopeLine(['-p', 'TasksMax=64', '-p', 'MemoryMax=2G']));
});

test('an invalid TasksMax is refused and names the setting', () => {
  for (const value of ['0', '-1', 'abc', '', '1.5']) {
    process.env[TASKS] = value;
    assert.throws(wrap, (e) => e.message.includes(TASKS), `value ${JSON.stringify(value)} should be refused`);
  }
});

test('an invalid MemoryMax is refused and names the setting', () => {
  for (const value of ['0', '1X', '', '1.5G', '-2G']) {
    process.env[MEMORY] = value;
    assert.throws(wrap, (e) => e.message.includes(MEMORY), `value ${JSON.stringify(value)} should be refused`);
  }
});

test('a limit set with no systemd-run on PATH is refused, not run unlimited', () => {
  const only = path.join(root, 'only-bwrap');
  makeExe(only, 'bwrap');
  process.env.PATH = only;
  process.env[TASKS] = '64';
  assert.throws(wrap, (e) => /systemd-run/.test(e.message) && /could not be made/.test(e.message));
});

test('a limit set with no bwrap on PATH is refused, not run unlimited', () => {
  const only = path.join(root, 'only-systemd');
  makeExe(only, 'systemd-run');
  process.env.PATH = only;
  process.env[MEMORY] = '1G';
  assert.throws(wrap, (e) => /bwrap/.test(e.message));
});

test('an argument holding a dollar sign reaches bwrap unchanged with a limit set', () => {
  process.env[TASKS] = '64';
  const r = sandbox.wrapWithSandbox('echo', ['$HOME'], { workDir, userFilesDir: userDir });
  assert.strictEqual(r.command, systemdRunFile);
  assert.deepStrictEqual(r.args.slice(0, 6), ['--user', '--scope', '--quiet', '--expand-environment=no', '-p', 'TasksMax=64']);
  assert.strictEqual(r.args[6], '--');
  assert.strictEqual(r.args[7], bwrapFile);
  assert.deepStrictEqual(r.args.slice(-3), ['--', 'echo', '$HOME']);
});
