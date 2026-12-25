'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The sweep gate (src/sweep-gate.js, 2026-11-03, ADR-0024). The REAL shipped bash is run against stub node scripts in a throwaway directory:
// sweep_gate_skips (scripts/agent-manager-common.sh). The wiring of the readmit and redo sweeps in scripts/queue-watcher.sh is checked as text.
// Run: node --test scripts/sweep-gate-wiring.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const COMMON_SH = path.join(__dirname, 'agent-manager-common.sh');
const WATCHER_SH = path.join(__dirname, 'queue-watcher.sh');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-gate-wiring-')); }

function stubDir(files) {
  const dir = tmpDir();
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

function skips(src, args) {
  const r = spawnSync('bash', ['-c', `source ${JSON.stringify(COMMON_SH)}; sweep_gate_skips ${args}`], { env: { ...process.env, PACKAGE_SRC_DIR: src }, encoding: 'utf8' });
  return r.status;
}

const gateStub = (answer) => `process.stdout.write(${JSON.stringify(answer)});`;

test('sweep_gate_skips succeeds only for the exact answer skip', () => {
  assert.equal(skips(stubDir({ 'sweep-gate.js': gateStub('skip\n') }), 'project /p'), 0);
  assert.equal(skips(stubDir({ 'sweep-gate.js': gateStub('run\n') }), 'project /p'), 1);
});

test('sweep_gate_skips fails open: garbage, empty output, a crash and a missing script all mean run', () => {
  assert.equal(skips(stubDir({ 'sweep-gate.js': gateStub('skipped soon\n') }), 'project /p'), 1);
  assert.equal(skips(stubDir({ 'sweep-gate.js': gateStub('') }), 'project /p'), 1);
  assert.equal(skips(stubDir({ 'sweep-gate.js': 'throw new Error("boom")' }), 'project /p'), 1);
  assert.equal(skips(stubDir({}), 'project /p'), 1);
});

test('sweep_gate_skips passes its arguments through untouched', () => {
  const out = path.join(tmpDir(), 'args.txt');
  const src = stubDir({ 'sweep-gate.js': `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2))); process.stdout.write('skip');` });
  assert.equal(skips(src, 'project "/a dir/with space"'), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), ['project', '/a dir/with space']);
});

test('active project: the redo sweep sits behind the global gate and runs in one place only; the readmit sweeps are not run inline in the watchdog', () => {
  const text = fs.readFileSync(WATCHER_SH, 'utf8');
  assert.match(text, /if sweep_gate_skips global-redo; then redo_supersede_result="skipped: nothing changed"\n\s+else redo_supersede_result="\$\(node "\$\{PACKAGE_SRC_DIR\}\/redo-supersede-sweep\.js"/);
  assert.equal((text.match(/node "\$\{PACKAGE_SRC_DIR\}\/redo-supersede-sweep\.js"/g) || []).length, 1);
  const code = text.split('\n').filter((l) => !/^\s*#/.test(l));
  assert.equal(code.some((l) => l.includes('branch-conflict-readmit-sweep.js')), false, 'no conflict sweep on a code line');
  assert.equal(code.some((l) => l.includes('branch-defect-readmit-sweep.js')), false, 'no defect sweep on a code line');
});
