'use strict';

// A stuck command is ended with everything it started, and the run closes. Real processes; every one of them ends by itself within a minute.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SUPERVISE = path.join(__dirname, 'command-supervise.js');
const run = (script) => spawnSync(process.execPath, [SUPERVISE, '1000', '--', 'bash', '-c', script], { encoding: 'utf8', timeout: 30000 });
const alive = (pid) => { try { return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };

test('a stuck command that waits on something it started: both are ended and the run closes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'supervise-tree-'));
  const note = path.join(dir, 'pid');
  try {
    const r = run(`sleep 45 & echo $! > ${note}; wait`);
    assert.equal(r.status, 124, `status ${r.status} signal ${r.signal}`);
    assert.match(r.stderr, /ended as stuck/);
    assert.equal(alive(Number(fs.readFileSync(note, 'utf8'))), false, 'what the command started is gone');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a command that left something behind holding its output does not keep the run open', () => {
  const r = run('sleep 40 & exit 0');
  assert.equal(r.status, 124, `status ${r.status} signal ${r.signal}`);
});
