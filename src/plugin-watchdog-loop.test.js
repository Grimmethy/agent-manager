'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// The plugins' watchdog scripts (the worker triggers) run on their own tick, whatever the watchdog's sweeps take (scripts/lib/plugin-watchdog-loop.sh).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const scripts = path.join(__dirname, '..', 'scripts');
const loop = path.join(scripts, 'lib', 'plugin-watchdog-loop.sh');

// A stand-in watchdog: starts the loop on a runner that records each run, then does `body`.
function watchdog(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwl-'));
  const runner = path.join(dir, 'runner.sh');
  const runs = path.join(dir, 'runs');
  fs.writeFileSync(runner, `echo run >> '${runs}'\n`);
  const r = spawnSync('bash', ['-c', `source '${loop}'; export ORC_TICK_SECS=1; start_plugin_watchdog_loop '${runner}' $$; ${body}`], { timeout: 30000, stdio: 'ignore' });
  assert.equal(r.status, 0);
  return () => { try { return fs.readFileSync(runs, 'utf8').trim().split('\n').length; } catch { return 0; } };
}

test('a slow sweep does not hold the triggers back', () => {
  const count = watchdog('sleep 4.5; kill $PLUGIN_WATCHDOG_LOOP_PID');
  assert.ok(count() >= 3, `the runner ran ${count()} times during a 4.5 s sweep with a 1 s tick`);
});

test('the loop ends by itself when the watchdog is gone', () => {
  const count = watchdog('sleep 0.3; exit 0');
  spawnSync('sleep', ['2.5']);
  const after = count();
  spawnSync('sleep', ['2.5']);
  assert.equal(count(), after);
});

test('queue-watcher.sh starts the loop before its sweeps and no longer runs the triggers inside a pass', () => {
  const text = fs.readFileSync(path.join(scripts, 'queue-watcher.sh'), 'utf8');
  const main = text.indexOf('\nwhile :; do\n');
  const start = text.indexOf('start_plugin_watchdog_loop "${SCRIPT_DIR}/run-plugin-watchdog-scripts.sh" "$$"');
  assert.ok(start > 0 && start < main, 'the loop is started before the main loop');
  assert.ok(!text.slice(main).includes('run-plugin-watchdog-scripts.sh"\n'), 'no inline run is left in the main loop');
});
