'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The watchdog tick (scripts/queue-watcher.sh) must not wait for its slow scripts. MEASURED inside the tick on 2026-12-02 (a 10 minute read-only sample): adhoc-staleness-flag.js 253 s,
// needs-clarification-triage.js 70 s (and once a 15 minute hang, which froze every trigger and the dead-lane respawn), fix-signature-sweep.js 18.5 s; everything else 9 s or less.
// The flag and the triage run as ONE detached chain (the triage needs the flag fresh), fix-signature-sweep detached on its own, both through start_singleton_bg with a lock.
// Detached 2026-12-23 (measured: 1010 s and 783 s in one pass): the two readmit sweeps run as readmit-sweeps.sh, detached through start_singleton_bg with READMIT_SWEEPS_LOCK.
// This test reads the REAL launch lines out of queue-watcher.sh and runs them with a fake slow `node` on PATH.
// Run: node --test scripts/queue-watcher-slow-detach.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LIB = path.join(__dirname, 'lib', 'start-singleton-bg.sh');
const text = fs.readFileSync(path.join(__dirname, 'queue-watcher.sh'), 'utf8');
const lineOf = (lock) => text.split('\n').find((l) => new RegExp(`^\\s*start_singleton_bg "\\$${lock}"`).test(l));
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test('queue-watcher.sh runs none of the three slow scripts inline in a command substitution, and starts the triage only inside the flag chain', () => {
  for (const script of ['adhoc-staleness-flag', 'needs-clarification-triage', 'fix-signature-sweep']) {
    assert.doesNotMatch(text, new RegExp(`\\$\\(\\s*node [^)]*${script}\\.js`), `${script} is not inline`);
  }
  assert.ok(lineOf('FIX_SIGNATURE_LOCK'), 'fix-signature-sweep launch line');
  const chain = lineOf('STALENESS_TRIAGE_LOCK');
  assert.ok(chain, 'chain launch line');
  assert.ok(chain.indexOf('adhoc-staleness-flag.js') < chain.indexOf('needs-clarification-triage.js'), 'the flag comes before the triage in the chain');
  assert.equal((text.match(/needs-clarification-triage\.js/g) || []).length >= 1, true);
  const code = text.split('\n').filter((l) => !/^\s*#/.test(l) && l.includes('needs-clarification-triage.js'));
  assert.equal(code.length, 1, 'exactly one non-comment line starts the triage, and it is the chain');
  assert.equal(code[0], chain, 'that line is the chain line');
  for (const v of ['STALENESS_TRIAGE_LOCK', 'FIX_SIGNATURE_LOCK']) assert.match(text, new RegExp(`^${v}=`, 'm'));
});

function world(sleep) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slow-detach-'));
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  const log = path.join(root, 'calls.log');
  // fake node: records which script it was asked to run (basename of its first argument), then stays alive like a slow sweep
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/bash\nbasename "$1" >> "${log}"\nsleep ${sleep}\n`, { mode: 0o755 });
  return { root, bin, log, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []) };
}
function run(w, lines) {
  const script = `source "${LIB}"\nPID_DIR="${w.root}"\nHOME_LOGS="${w.root}"\nPACKAGE_SRC_DIR="${w.root}/src"\nSCRIPT_DIR="${w.root}"\nSTALENESS_TRIAGE_LOCK="${w.root}/st.lock"\nFIX_SIGNATURE_LOCK="${w.root}/fs.lock"\nREADMIT_SWEEPS_LOCK="${w.root}/rs.lock"\n${lines.join('\n')}\n`;
  const t0 = Date.now();
  const r = spawnSync('bash', ['-c', script], { env: { ...process.env, PATH: `${w.bin}:${process.env.PATH}` }, encoding: 'utf8', timeout: 20000 });
  return { r, took: Date.now() - t0 };
}

test('the real launch lines return at once; a second tick starts no second copy; the chain runs the flag BEFORE the triage', () => {
  const w = world(2);
  const chain = lineOf('STALENESS_TRIAGE_LOCK');
  const fix = lineOf('FIX_SIGNATURE_LOCK');
  const { r, took } = run(w, [chain, fix, chain, fix]);   // two ticks
  assert.equal(r.status, 0, r.stderr);
  assert.ok(took < 2000, `four launches returned in ${took} ms while each fake script sleeps 2 s`);
  wait(900);
  assert.deepEqual(w.calls().sort(), ['adhoc-staleness-flag.js', 'fix-signature-sweep.js'], 'one flag and one fix-signature started, no second copies, the triage not yet');
  wait(3500);
  assert.deepEqual(w.calls().filter((c) => c !== 'fix-signature-sweep.js'), ['adhoc-staleness-flag.js', 'needs-clarification-triage.js'], 'the triage ran after the flag finished');
});

test('a hung triage holds only its chain: the next tick returns at once and the fix-signature sweep still starts', () => {
  const w = world(6);
  const chain = lineOf('STALENESS_TRIAGE_LOCK');
  const fix = lineOf('FIX_SIGNATURE_LOCK');
  run(w, [chain]);
  wait(400);
  const second = run(w, [chain, fix]);
  assert.ok(second.took < 2000, `the second tick returned in ${second.took} ms with the first chain still running`);
  wait(600);
  assert.equal(w.calls().filter((c) => c === 'adhoc-staleness-flag.js').length, 1, 'still one chain');
  assert.equal(w.calls().includes('fix-signature-sweep.js'), true, 'fix-signature started although the chain is busy');
  wait(13000);   // let the fake scripts end so nothing is left running
});

test('the readmit sweeps launch line is defined, and the real line run twice returns at once and starts one copy', () => {
  assert.match(text, /^READMIT_SWEEPS_LOCK=/m);
  const w = world(2);
  // slow stub readmit-sweeps.sh in the same folder the launch line resolves SCRIPT_DIR to
  fs.writeFileSync(path.join(w.root, 'readmit-sweeps.sh'), `echo readmit-sweeps.sh >> "${w.log}"\nsleep 2\n`);
  const readmit = lineOf('READMIT_SWEEPS_LOCK');
  assert.ok(readmit, 'readmit-sweeps launch line');
  const { r, took } = run(w, [readmit, readmit]);   // two ticks
  assert.equal(r.status, 0, r.stderr);
  assert.ok(took < 2000, `two readmit launches returned in ${took} ms while the stub sleeps 2 s`);
  wait(900);
  assert.deepEqual(w.calls(), ['readmit-sweeps.sh'], 'one readmit-sweeps copy started, no second copy');
  wait(1600);
});

test('system-report and derived-premise run detached: no command substitution, each has a lock and a start_singleton_bg launch line', () => {
  assert.doesNotMatch(text, /\$\([^)]*(derived-premise-sweep|system-report)\.js/, 'neither script runs in a command substitution');
  assert.match(text, /^SYSTEM_REPORT_LOCK=/m);
  assert.match(text, /^DERIVED_PREMISE_LOCK=/m);
  assert.ok(lineOf('SYSTEM_REPORT_LOCK'), 'system-report launch line');
  assert.ok(lineOf('DERIVED_PREMISE_LOCK'), 'derived-premise-sweep launch line');
});

test('the real system-report and derived-premise launch lines run twice at once and start one copy of each', () => {
  const w = world(2);
  const sr = lineOf('SYSTEM_REPORT_LOCK');
  const dp = lineOf('DERIVED_PREMISE_LOCK');
  const defs = ['SYSTEM_REPORT_LOCK="' + w.root + '/sr.lock"', 'DERIVED_PREMISE_LOCK="' + w.root + '/dp.lock"'];
  const { r, took } = run(w, [...defs, sr, sr, dp, dp]);   // two ticks
  assert.equal(r.status, 0, r.stderr);
  assert.ok(took < 2000, 'four launches returned in ' + took + ' ms while each fake script sleeps 2 s');
  wait(900);
  assert.deepEqual(w.calls().sort(), ['derived-premise-sweep.js', 'system-report.js'], 'one copy of each, no second copies');
  wait(1600);
});

test('the system-report launch line still passes --check-due', () => {
  assert.match(lineOf('SYSTEM_REPORT_LOCK') || '', /--check-due/);
});
