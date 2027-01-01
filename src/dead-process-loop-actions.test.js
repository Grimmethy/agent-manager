'use strict';
// Action-level tests for scripts/lib/dead-process-loop.sh: start count per pass, reason/args fidelity, and the pid gate.
// Runs real dead_process_pass in bash with a stub `node` (counts starts, serves canned checker output), a stub `kill`, and a fake local-worker.sh.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LIB = path.resolve(__dirname, '..', 'scripts', 'lib', 'dead-process-loop.sh');

function run(actions) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dpl-actions-'));
  const bin = path.join(tmp, 'bin');
  const pidDir = path.join(tmp, 'pids');
  const logDir = path.join(tmp, 'logs');
  const scriptDir = path.join(tmp, 'scripts');
  const srcDir = path.join(tmp, 'src');
  for (const d of [bin, pidDir, logDir, scriptDir, srcDir]) fs.mkdirSync(d, { recursive: true });
  const startsLog = path.join(tmp, 'node-starts.log');
  const killLog = path.join(tmp, 'kill.log');
  const argsFile = path.join(tmp, 'worker-args.txt');
  const checkerOut = path.join(tmp, 'checker.out');
  fs.writeFileSync(checkerOut, actions.map((a) => JSON.stringify(a)).join('\n') + '\n');
  fs.writeFileSync(path.join(bin, 'node'), [
    '#!/bin/bash',
    'echo start >> "' + startsLog + '"',
    'case "$1" in *dead-process-check.js) cat "' + checkerOut + '"; exit 0;; esac',
    'exec "' + process.execPath + '" "$@"',
  ].join('\n') + '\n', { mode: 0o755 });
  fs.writeFileSync(path.join(scriptDir, 'local-worker.sh'),
    '#!/bin/bash\nprintf "%s\\n" "$@" > "' + argsFile + '"\n', { mode: 0o755 });

  const driver = [
    'source "' + LIB + '"',
    'start_singleton_bg() { :; }',
    'kill() { echo "kill $*" >> "' + killLog + '"; if [[ "$1" == "-0" ]]; then return 1; fi; return 0; }',
    'PACKAGE_SRC_DIR="' + srcDir + '"',
    'PID_DIR="' + pidDir + '"',
    'LOG_DIR="' + logDir + '"',
    'HOME_LOGS="' + logDir + '"',
    'SCRIPT_DIR="' + scriptDir + '"',
    'dead_process_pass',
    'wait',
  ].join('\n');

  const res = spawnSync('bash', ['-c', driver], {
    encoding: 'utf8',
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH },
  });
  const starts = fs.existsSync(startsLog) ? fs.readFileSync(startsLog, 'utf8').split('\n').filter(Boolean).length : 0;
  const kills = fs.existsSync(killLog) ? fs.readFileSync(killLog, 'utf8').split('\n').filter(Boolean) : [];
  const workerArgs = fs.existsSync(argsFile) ? fs.readFileSync(argsFile, 'utf8').split('\n').filter((l) => l !== '') : null;
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, starts, kills, workerArgs };
}

const flag = (id, reason = 'stale 9s, pid gone') => ({ action: 'flag', instanceId: id, pid: null, heartbeat: '1700000000000', reason });

test('one check and one parser node start per pass, whatever the action count', () => {
  const one = run([flag('worker-1')]);
  const many = run(Array.from({ length: 20 }, (_, i) => flag('worker-' + i)));
  assert.equal(one.status, 0, one.stderr);
  assert.equal(many.status, 0, many.stderr);
  assert.equal(one.starts, 2);
  assert.equal(many.starts, 2);
});

test('a reason with spaces, quotes and a semicolon arrives whole in the flag log and in restart args', () => {
  const reason = 'stale 9s, pid "gone"; x y';
  const args = ['worker-1', 'a b;"c"'];
  const r = run([
    flag('worker-7', reason),
    { action: 'restart', instanceId: 'worker-1', pid: 4242, heartbeat: '1700000000000', reason, script: 'local-worker.sh', args, pidfileName: 'worker-1.pid' },
  ]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stderr.includes('[watchdog] worker-7 looks dead (' + reason + ') but no restart rule matches'), r.stderr);
  assert.deepEqual(r.workerArgs, args);
});

test('kill-orphan and restart act on valid pids; an empty or non-numeric pid is logged and not killed', () => {
  const r = run([
    { action: 'kill-orphan', instanceId: 'orphan-1', pid: 5555, heartbeat: '', reason: 'orphan' },
    { action: 'kill-orphan', instanceId: 'orphan-2', pid: 'abc', heartbeat: '', reason: 'orphan' },
    { action: 'restart', instanceId: 'worker-9', pid: 'x1', heartbeat: '', reason: 'bad pid', script: 'local-worker.sh', args: ['worker-9'], pidfileName: 'worker-9.pid' },
    flag('worker-3', 'no pid recorded'),
  ]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.kills, ['kill -9 5555']);
  assert.ok(r.stderr.includes('skipped kill-orphan action for orphan-2'), r.stderr);
  assert.ok(r.stderr.includes('skipped restart action for worker-9'), r.stderr);
  assert.ok(r.stderr.includes('[watchdog] worker-3 looks dead (no pid recorded) but no restart rule matches'), r.stderr);
  assert.equal(r.workerArgs, null);
});
