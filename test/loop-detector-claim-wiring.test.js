'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Exit-code contract of the loop-detector CLI that local-worker.sh branches on:
// 3 = skip (unchanged), 0 = proceed, 2 = usage or read error (fail open in the worker).

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, '..', 'src', 'loop-detector.js');

function run(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

test('usage error exits 2 (worker proceeds)', () => {
  const r = run([], {});
  assert.strictEqual(r.status, 2);
});

test('unknown task in an empty pipeline dir exits 0 (worker proceeds)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopdet-'));
  const r = run(['HUB-does-not-exist', 'draft'], { AGENT_MANAGER_PIPELINE_DIR: dir });
  assert.strictEqual(r.status, 0, r.stderr);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('wiring present: local-worker.sh calls loop-detector with exit-3-only skip', () => {
  const sh = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'local-worker.sh'), 'utf8');
  const calls = sh.split('\n').filter((l) => l.includes('loop-detector.js'));
  assert.strictEqual(calls.length, 1);
  assert.ok(sh.includes('-eq 3'), 'skip branch must test exit code 3');
});
