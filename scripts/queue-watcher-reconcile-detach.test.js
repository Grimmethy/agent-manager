'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The watchdog tick (scripts/queue-watcher.sh) must start brain-dump-reconcile-sweep.js DETACHED and single-instance, never inline: a run took 20 to 28 minutes at 100% CPU and,
// run inline, held every trigger the tick starts behind it. This test reads the REAL launch line out of queue-watcher.sh and runs it with a fake slow `node` on PATH.
// Run: node --test scripts/queue-watcher-reconcile-detach.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const WATCHER = path.join(__dirname, 'queue-watcher.sh');
const LIB = path.join(__dirname, 'lib', 'start-singleton-bg.sh');
const text = fs.readFileSync(WATCHER, 'utf8');

test('queue-watcher.sh starts the reconcile sweep through start_singleton_bg and never runs it inline in a command substitution', () => {
  assert.match(text, /^\s*start_singleton_bg "\$BRAIN_DUMP_RECONCILE_LOCK" .*brain-dump-reconcile-sweep\.js"\s*$/m);
  assert.doesNotMatch(text, /\$\(\s*node [^)]*brain-dump-reconcile-sweep\.js/);
  assert.match(text, /^BRAIN_DUMP_RECONCILE_LOCK=/m);
});

test('the real launch line returns at once while the sweep runs, and a second launch while it runs starts no second copy', () => {
  const line = text.split('\n').find((l) => /^\s*start_singleton_bg "\$BRAIN_DUMP_RECONCILE_LOCK"/.test(l));
  assert.ok(line, 'launch line found');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-detach-'));
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  const starts = path.join(root, 'starts.log');
  // A fake `node`: records that it started, then stays alive for a few seconds like a long sweep.
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/bash\necho started >> "${starts}"\nsleep 4\n`, { mode: 0o755 });
  const script = `source "${LIB}"\nBRAIN_DUMP_RECONCILE_LOCK="${root}/reconcile.lock"\nHOME_LOGS="${root}"\nPACKAGE_SRC_DIR="${root}/src"\n${line}\n${line}\n`;
  const t0 = Date.now();
  const r = spawnSync('bash', ['-c', script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8', timeout: 20000 });
  const took = Date.now() - t0;
  assert.equal(r.status, 0, r.stderr);
  assert.ok(took < 2500, `two launches returned in ${took} ms, long before the 4 s sweep ends`);
  const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  wait(800);
  assert.equal(fs.readFileSync(starts, 'utf8').trim().split('\n').length, 1, 'exactly one copy started although launched twice');
  wait(4500); // let the fake sweep end so nothing is left running
});
