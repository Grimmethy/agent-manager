'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// The watchdog's heartbeat is written on its own tick, whatever the sweeps take (scripts/lib/heartbeat-loop.sh).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const scripts = path.join(__dirname, '..', 'scripts');
const loop = path.join(scripts, 'lib', 'heartbeat-loop.sh');

// A stand-in watchdog: write_heartbeat_file records each call, the loop starts, then `body` runs. Returns the recorded lines.
function watchdog(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbl-'));
  const beats = path.join(dir, 'beats');
  const script = `write_heartbeat_file() { echo "$1|$2|$6" >> '${beats}'; }; source '${loop}'; export ORC_TICK_SECS=1; start_heartbeat_loop $$ inst-1 2026-12-15T00:00:00Z; ${body}`;
  const r = spawnSync('bash', ['-c', script], { timeout: 30000, stdio: 'ignore' });
  assert.equal(r.status, 0);
  return () => { try { return fs.readFileSync(beats, 'utf8').trim().split('\n'); } catch { return []; } };
}

test('a slow sweep does not stop the heartbeat', () => {
  const lines = watchdog('sleep 4.5; kill $HEARTBEAT_LOOP_PID');
  assert.ok(lines().length >= 3, `${lines().length} heartbeats during a 4.5 s sweep with a 1 s tick`);
  assert.equal(lines()[0], 'inst-1|idle|2026-12-15T00:00:00Z');
  assert.ok(lines().length <= 7, `${lines().length} heartbeats in 4.5 s: the tick is ORC_TICK_SECS, not a busy loop`);
});

test('the loop ends by itself when the watchdog is gone', () => {
  const lines = watchdog('sleep 0.3; exit 0');
  spawnSync('sleep', ['2.5']);
  const after = lines().length;
  spawnSync('sleep', ['2.5']);
  assert.equal(lines().length, after);
});

test('queue-watcher.sh starts the loop before its main loop and no longer writes the heartbeat inside a pass', () => {
  const text = fs.readFileSync(path.join(scripts, 'queue-watcher.sh'), 'utf8');
  const main = text.indexOf('\nwhile :; do\n');
  const start = text.indexOf('start_heartbeat_loop "$$" "$INSTANCE_ID" "$STARTED_AT"');
  assert.ok(start > 0 && start < main, 'the loop is started before the main loop');
  assert.ok(!text.slice(main).includes('write_heartbeat_file "$INSTANCE_ID" "idle"'), 'no inline heartbeat is left in the main loop');
});
