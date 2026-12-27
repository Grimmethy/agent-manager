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
