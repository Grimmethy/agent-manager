'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Dead-process detection runs on its own tick, whatever the sweeps take (scripts/lib/dead-process-loop.sh).
// No real kill: the stand-in dead-process-check.js only prints a "flag" action, which the loop logs and never acts on.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const scripts = path.join(__dirname, '..', 'scripts');
const loop = path.join(scripts, 'lib', 'dead-process-loop.sh');

// A stand-in watchdog: the loop starts, then `body` runs (the slow sweep). Returns what the stand-in detector was asked and what the loop logged.
function watchdog(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dpl-'));
  const src = path.join(dir, 'src');
  fs.mkdirSync(src);
  const runs = path.join(dir, 'runs');
  fs.writeFileSync(path.join(src, 'dead-process-check.js'),
    `require('fs').appendFileSync(${JSON.stringify(runs)}, 'x\\n'); console.log(JSON.stringify({action:'flag',instanceId:'lane-x',reason:'stale heartbeat'}));\n`);
  const err = path.join(dir, 'stderr');
  const script = `export PACKAGE_SRC_DIR='${src}' HOME_LOGS='${dir}' PID_DIR='${dir}' LOG_DIR='${dir}' SCRIPT_DIR='${scripts}' ORC_TICK_SECS=1; source '${loop}'; start_dead_process_loop $$; ${body}`;
  const r = spawnSync('bash', ['-c', script], { timeout: 30000, stdio: ['ignore', 'ignore', fs.openSync(err, 'w')] });
  assert.equal(r.status, 0);
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  return { runs: () => read(runs).trim().split('\n').filter(Boolean).length, stderr: () => read(err) };
}

test('a slow sweep does not stop dead-process detection', () => {
  const w = watchdog('sleep 4.5; kill $DEAD_PROCESS_LOOP_PID');
  assert.ok(w.runs() >= 3, `${w.runs()} detections during a 4.5 s sweep with a 1 s tick`);
  assert.ok(w.runs() <= 7, `${w.runs()} detections in 4.5 s: the tick is ORC_TICK_SECS, not a busy loop`);
  assert.match(w.stderr(), /lane-x looks dead \(stale heartbeat\) but no restart rule matches -- flagging only/);
});

test('the loop ends by itself when the watchdog is gone', () => {
  const w = watchdog('sleep 0.3; exit 0');
  spawnSync('sleep', ['2.5']);
  const after = w.runs();
  spawnSync('sleep', ['2.5']);
  assert.equal(w.runs(), after);
});

test('queue-watcher.sh starts the loop before its main loop and no longer runs the detector inside a pass', () => {
  const text = fs.readFileSync(path.join(scripts, 'queue-watcher.sh'), 'utf8');
  const main = text.indexOf('\nwhile :; do\n');
  const start = text.indexOf('start_dead_process_loop "$$"');
  assert.ok(start > 0 && start < main, 'the loop is started before the main loop');
  assert.ok(!text.slice(main).includes('dead-process-check.js"'), 'no inline detector run is left in the main loop');
  assert.ok(text.includes('"$DEAD_PROCESS_LOOP_PID"'), 'the exit trap stops the loop');
});

// --- Pass-level tests (dead_process_pass): a stand-in checker, a node wrapper that counts starts, and bash in its own pid namespace when unshare allows it. ---
function ownNamespaceWorks() {
  try { return spawnSync('unshare', ['--pid', '--fork', 'true'], { timeout: 5000 }).status === 0; } catch (e) { return false; }
}
const USE_NAMESPACE = ownNamespaceWorks();

// emit: JS source for the stand-in checker; out(action) prints one action line.
function rig(emit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dpl-rig-'));
  const src = path.join(dir, 'src');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(src);
  fs.mkdirSync(bin);
  const starts = path.join(dir, 'node-starts');
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\necho x >> '${starts}'\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(src, 'dead-process-check.js'), `const out = (a) => console.log(JSON.stringify(a));\n${emit}\n`);
  fs.writeFileSync(path.join(dir, 'standin.sh'), `printf '%s\\0' "$@" > '${path.join(dir, 'args')}'\n`);
  return { dir, src, bin, starts, args: path.join(dir, 'args'), killLog: path.join(dir, 'kills') };
}

function runPass(r, body) {
  const script = `export PATH='${r.bin}':"$PATH" PACKAGE_SRC_DIR='${r.src}' HOME_LOGS='${r.dir}' PID_DIR='${r.dir}' LOG_DIR='${r.dir}' SCRIPT_DIR='${r.dir}' ORC_TICK_SECS=1; start_singleton_bg() { :; }; source '${loop}'; ${body}`;
  return USE_NAMESPACE
    ? spawnSync('unshare', ['--pid', '--fork', 'bash', '-c', script], { timeout: 30000, encoding: 'utf8' })
    : spawnSync('bash', ['-c', script], { timeout: 30000, encoding: 'utf8' });
}

const countLines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).length : 0);

test('one flag and twenty flags start the same number of Node programs', () => {
  const starts = [1, 20].map((n) => {
    const r = rig(`for (let i = 0; i < ${n}; i++) out({ action: 'flag', instanceId: 'lane-' + i, pid: 4242, heartbeat: 'hb', reason: 'stale heartbeat', script: '', pidfileName: '', args: [] });`);
    const res = runPass(r, 'dead_process_pass');
    assert.equal(res.status, 0, res.stderr);
    return countLines(r.starts);
  });
  assert.ok(starts[0] > 0, 'the pass starts node programs');
  assert.equal(starts[1], starts[0], `1 flag started ${starts[0]} node programs, 20 flags started ${starts[1]}`);
});

test('a flag is logged once per instance, pid and heartbeat; a changed heartbeat logs again', () => {
  const r = rig(`const hb = require('fs').readFileSync(require('path').join(__dirname, '..', 'heartbeat'), 'utf8').trim(); out({ action: 'flag', instanceId: 'lane-x', pid: 4242, heartbeat: hb, reason: 'stale heartbeat', script: '', pidfileName: '', args: [] });`);
  const hbFile = path.join(r.dir, 'heartbeat');
  const res = runPass(r, `echo hb1 > '${hbFile}'; dead_process_pass; echo M1 >&2; dead_process_pass; echo M2 >&2; echo hb2 > '${hbFile}'; dead_process_pass; echo M3 >&2`);
  assert.equal(res.status, 0, res.stderr);
  const [first, same, changed] = res.stderr.split(/^M[123]\n/m);
  const flags = (s) => (s.match(/flagging only/g) || []).length;
  assert.equal(flags(first), 1, 'the first pass logs the flag');
  assert.equal(flags(same), 0, 'the second pass over the same dead instance logs nothing');
  assert.equal(flags(changed), 1, 'a new heartbeat logs again');
});

test('a reason with spaces, quotes and a semicolon arrives whole in the flag line and the restart args', () => {
  const reason = 'stale "heartbeat"; pid gone';
  const r = rig(`const reason = ${JSON.stringify(reason)}; out({ action: 'flag', instanceId: 'lane-q', pid: 4242, heartbeat: 'hb', reason, script: '', pidfileName: '', args: [] }); out({ action: 'restart', instanceId: 'lane-r', pid: 4242, heartbeat: 'hb', reason, script: 'standin.sh', pidfileName: 'standin.pid', args: ['lane-r', reason] });`);
  const res = runPass(r, 'dead_process_pass; sleep 1');
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stderr.includes(`lane-q looks dead (${reason}) but no restart rule matches`), res.stderr);
  assert.deepEqual(fs.readFileSync(r.args, 'utf8').split('\0'), ['lane-r', reason, '']);
});

test('kill-orphan and restart act as before with a stand-in kill; empty or non-numeric pids are skipped', () => {
  const r = rig(`out({ action: 'kill-orphan', instanceId: 'orphan-a', pid: 999991, heartbeat: '', reason: 'orphan', script: '', pidfileName: '', args: [] }); out({ action: 'kill-orphan', instanceId: 'orphan-b', pid: '', heartbeat: '', reason: 'orphan', script: '', pidfileName: '', args: [] }); out({ action: 'restart', instanceId: 'lane-c', pid: 'abc', heartbeat: '', reason: 'gone', script: 'standin.sh', pidfileName: 'standin.pid', args: ['lane-c'] }); out({ action: 'restart', instanceId: 'lane-d', pid: 999992, heartbeat: '', reason: 'gone', script: 'standin.sh', pidfileName: 'standin.pid', args: ['lane-d'] });`);
  const res = runPass(r, `kill() { echo "$*" >> '${r.killLog}'; return 0; }; dead_process_pass; sleep 1`);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(r.killLog, 'utf8'), '-9 999991\n', 'only the valid kill-orphan pid is killed');
  assert.match(res.stderr, /skipped kill-orphan action for orphan-b: pid '' is not a positive integer/);
  assert.match(res.stderr, /skipped restart action for lane-c: pid abc is not a positive integer/);
  assert.match(res.stderr, /restarted lane-d/);
  assert.equal(fs.readFileSync(r.args, 'utf8'), 'lane-d\0');
});

test('a restart or kill-orphan whose pid is not a positive whole number is skipped, and a live process the test started is left alone', () => {
  const r = rig(`out({ action: 'kill-orphan', instanceId: 'orphan-z', pid: '12x', heartbeat: '', reason: 'orphan', script: '', pidfileName: '', args: [] }); out({ action: 'restart', instanceId: 'lane-z', pid: '+7', heartbeat: '', reason: 'gone', script: 'standin.sh', pidfileName: 'standin.pid', args: ['lane-z'] }); out({ action: 'restart-after-kill', instanceId: 'lane-y', pid: '0x1', heartbeat: '', reason: 'gone', script: 'standin.sh', pidfileName: 'standin.pid', args: ['lane-y'] });`);
  const res = runPass(r, `kill() { if [ "$1" = -9 ]; then echo "$*" >> '${r.killLog}'; return 0; fi; builtin kill "$@"; }; sleep 20 >/dev/null 2>&1 & child=$!; dead_process_pass; sleep 1; if builtin kill -0 "$child" 2>/dev/null; then echo ALIVE >&2; else echo GONE >&2; fi; builtin kill -9 "$child"`);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stderr.includes('ALIVE'), 'the process the test started is still alive');
  assert.ok(!fs.existsSync(r.killLog), 'no kill was sent for an invalid pid');
  assert.ok(!fs.existsSync(r.args), 'no restart was run for an invalid pid');
  assert.match(res.stderr, /skipped kill-orphan action for orphan-z/);
  assert.match(res.stderr, /skipped restart action for lane-z/);
  assert.match(res.stderr, /skipped restart-after-kill action for lane-y/);
});

test('a checker that exits non-zero makes the pass take no action', () => {
  const r = rig(`out({ action: 'restart', instanceId: 'lane-f', pid: 4242, heartbeat: 'hb', reason: 'gone', script: 'standin.sh', pidfileName: 'standin.pid', args: ['lane-f'] }); process.exit(1);`);
  const res = runPass(r, 'dead_process_pass; sleep 1; true');
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!fs.existsSync(r.args), 'the restart was not run');
  assert.match(res.stderr, /exited 1 -- no action this pass/);
});

test('a truncated record fails closed: the reader returns 2 instead of a record', () => {
  const r = rig('');
  const f = path.join(r.dir, 'records');
  fs.writeFileSync(f, 'ok\0restart\0lane-t\0');
  const res = spawnSync('bash', ['-c', `source '${loop}'; read_dead_process_record 3< '${f}'; echo rc=$?`], { timeout: 30000, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'rc=2');
});

test('a flag whose pid changes logs again even when its heartbeat is the same', () => {
  const r = rig(`const pid = Number(require('fs').readFileSync(require('path').join(__dirname, '..', 'pid'), 'utf8').trim()); out({ action: 'flag', instanceId: 'lane-p', pid, heartbeat: 'hb', reason: 'stale heartbeat', script: '', pidfileName: '', args: [] });`);
  const pidFile = path.join(r.dir, 'pid');
  const res = runPass(r, `echo 4242 > '${pidFile}'; dead_process_pass; echo M1 >&2; dead_process_pass; echo M2 >&2; echo 4343 > '${pidFile}'; dead_process_pass; echo M3 >&2`);
  assert.equal(res.status, 0, res.stderr);
  const [first, same, changed] = res.stderr.split(/^M[123]\n/m);
  const flags = (s) => (s.match(/flagging only/g) || []).length;
  assert.equal(flags(first), 1, 'the first pass logs the flag');
  assert.equal(flags(same), 0, 'the same pid and heartbeat logs nothing');
  assert.equal(flags(changed), 1, 'a changed pid logs again');
});
