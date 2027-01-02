'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// scripts/readmit-sweeps.sh: the branch-conflict and branch-defect re-admission sweeps for the active project and for each pool project.
// The REAL script runs against stub node scripts in a throwaway directory (the same way scripts/sweep-gate-wiring.test.js runs its pool block).
// Run: node --test scripts/readmit-sweeps.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'readmit-sweeps.sh');
const LIB = path.join(__dirname, 'lib', 'start-singleton-bg.sh');
const HOME_PIPE = '/pipe/home';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'readmit-sweeps-')); }
function waitMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
const LIMIT_MS = 60000;   // a sweep that never starts fails its test after this long
// Waits until pred() holds, re-checking every 200 ms, up to LIMIT_MS. On timeout the test fails and prints the sweep lines it last saw.
function waitFor(log, pred, what) {
  const end = Date.now() + LIMIT_MS;
  while (!pred() && Date.now() < end) waitMs(200);
  assert.ok(pred(), `${what} not seen within ${LIMIT_MS} ms; calls seen: ${JSON.stringify(readCalls(log))}`);
}

function readCalls(log) {
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
}

// The sweep lines only, as 'conflict <pipe>' / 'defect <pipe>' (ACTIVE for the home project).
const sweeps = (calls) => calls.filter((c) => /^(conflict|defect) /.test(c)).map((c) => c.split(' ').slice(0, 2).join(' '));

// Stub node scripts. Every stub appends one line to calls.log; sweeps name the project from POOL_MARK (set by the pool-projects.js stub).
function makeSrc({ conflictExit = 0, sleepMs = 0 } = {}) {
  const dir = tmpDir();
  const src = path.join(dir, 'src');
  fs.mkdirSync(src);
  const log = path.join(dir, 'calls.log');
  const L = JSON.stringify(log);
  const E = JSON.stringify(dir);
  const files = {
    'pool-projects.js': `const fs = require('fs'); const a = process.argv.slice(2);
if (a[0] === '--all') { fs.appendFileSync(${L}, 'pool-all\\n'); if (!process.env.POOL_EMPTY) console.log(['/pipe/A', '/pipe/B'].join('\\n')); }
else if (a[0] === '--env-args') { fs.appendFileSync(${L}, 'env-args ' + a[1] + ' ' + (a[2] || '') + '\\n'); if (!(process.env.POOL_NOARGS || '').split(',').includes(a[1])) { console.log('POOL_MARK=' + a[1]); console.log('AGENT_MANAGER_INSTANCES_DIR=' + (a[2] || '')); } }`,
    'sweep-gate.js': `const fs = require('fs'); const a = process.argv.slice(2); const pipe = a[1];
fs.appendFileSync(${L}, 'gate ' + a.join(' ') + '\\n');
let answer = (process.env.GATE_SKIP || '').split(',').includes(pipe) ? 'skip' : 'run';
if (process.env.GATE_RUN_THEN_SKIP === pipe) {
  const n = fs.readFileSync(${L}, 'utf8').split('\\n').filter((l) => l === 'gate project ' + pipe).length;
  answer = n === 1 ? 'run' : 'skip';
}
process.stdout.write(answer + '\\n');`,
    'branch-conflict-readmit-sweep.js': `const fs = require('fs');
fs.appendFileSync(${L}, 'conflict ' + (process.env.POOL_MARK || 'ACTIVE') + ' readmit=' + (process.env.AGENT_MANAGER_CONFLICT_READMIT || '-') + '\\n');
fs.appendFileSync(${L}, 'instances ' + (process.env.POOL_MARK || 'ACTIVE') + ' ' + (process.env.AGENT_MANAGER_INSTANCES_DIR || '-') + '\\n');
console.log('checked 0');
setTimeout(() => { fs.writeFileSync(${E} + '/ended-conflict', ''); process.exit(${conflictExit}); }, ${sleepMs});`,
    'branch-defect-readmit-sweep.js': `const fs = require('fs');
fs.appendFileSync(${L}, 'defect ' + (process.env.POOL_MARK || 'ACTIVE') + '\\n');
console.log('checked 1');
fs.writeFileSync(${E} + '/ended-defect', '');`,
  };
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(src, name), body);
  return { dir, src, log };
}

// A copy of the environment without any AGENT_MANAGER_* setting, so the host's own switches cannot leak in.
function scrubbedEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('AGENT_MANAGER_')) delete env[k];
  return { ...env, PACKAGE_SRC_DIR: extra.src, AGENT_MANAGER_PIPELINE_DIR: HOME_PIPE, ...extra.vars };
}

function runScript(vars = {}, opts = {}) {
  const made = makeSrc(opts);
  const r = spawnSync('bash', [SCRIPT], { env: scrubbedEnv({ src: made.src, vars }), encoding: 'utf8' });
  return { r, calls: readCalls(made.log) };
}

test('active project, then each pool project: the conflict sweep before the defect sweep, each pool project run with the environment its pool-projects.js stub printed', () => {
  const { r, calls } = runScript();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sweeps(calls), ['conflict ACTIVE', 'defect ACTIVE', 'conflict /pipe/A', 'defect /pipe/A', 'conflict /pipe/B', 'defect /pipe/B']);
});

test('the gate is asked once for the active project: when it answers run the first time and skip the second, the defect sweep still runs', () => {
  const { r, calls } = runScript({ GATE_RUN_THEN_SKIP: HOME_PIPE });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.filter((c) => c === `gate project ${HOME_PIPE}`).length, 1, 'one question for the active project');
  assert.ok(calls.includes('defect ACTIVE'), 'the defect sweep ran');
});

test('a pool project whose gate answers skip runs neither sweep', () => {
  const { r, calls } = runScript({ GATE_SKIP: '/pipe/A' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sweeps(calls), ['conflict ACTIVE', 'defect ACTIVE', 'conflict /pipe/B', 'defect /pipe/B']);
});

test('AGENT_MANAGER_SWEEP_POOL=false: only the active project is swept and pool-projects.js is not called', () => {
  const { r, calls } = runScript({ AGENT_MANAGER_SWEEP_POOL: 'false' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sweeps(calls), ['conflict ACTIVE', 'defect ACTIVE']);
  assert.equal(calls.filter((c) => c.startsWith('pool-all') || c.startsWith('env-args')).length, 0);
});

test('AGENT_MANAGER_CONFLICT_READMIT=off in the environment: the conflict stub is still started and sees that value, and the defect sweep runs too', () => {
  const { r, calls } = runScript({ AGENT_MANAGER_CONFLICT_READMIT: 'off' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(calls.includes('conflict ACTIVE readmit=off'));
  assert.ok(calls.includes('defect ACTIVE'));
});

test('the conflict stub exits 3: its line says exit=3 and the defect sweep still runs', () => {
  const { r, calls } = runScript({}, { conflictExit: 3 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /branch-conflict-readmit-sweep exit=3 /);
  assert.ok(calls.includes('defect ACTIVE'));
});

test('each pool sweep sees the environment printed by the pool-projects.js stub', () => {
  const { r, calls } = runScript();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sweeps(calls).filter((c) => /\/pipe\/[AB]$/.test(c.split(' ')[1])), ['conflict /pipe/A', 'defect /pipe/A', 'conflict /pipe/B', 'defect /pipe/B']);
});

test('a pool project with no env args gets a skip line and no sweep; the other pool project still runs', () => {
  const { r, calls } = runScript({ POOL_NOARGS: '/pipe/B' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[readmit-sweeps\] \/pipe\/B skipped: no env args/);
  assert.deepEqual(sweeps(calls), ['conflict ACTIVE', 'defect ACTIVE', 'conflict /pipe/A', 'defect /pipe/A']);
});

test('the home instances folder given to pool-projects.js is absolute and ends in /instances, and each pool sweep sees that same path in AGENT_MANAGER_INSTANCES_DIR', () => {
  const { r, calls } = runScript();
  assert.equal(r.status, 0, r.stderr);
  const homes = calls.filter((c) => c.startsWith('env-args ')).map((c) => c.split(' ')[2]);
  assert.equal(homes.length, 2, 'one call per pool project');
  for (const h of homes) {
    assert.ok(path.isAbsolute(h), `${h} is absolute`);
    assert.ok(h.endsWith('/instances'), `${h} ends in /instances`);
  }
  assert.ok(calls.includes(`instances /pipe/A ${homes[0]}`), 'pool A sweep sees its home folder');
  assert.ok(calls.includes(`instances /pipe/B ${homes[1]}`), 'pool B sweep sees its home folder');
});

test('a relative AGENT_MANAGER_INSTANCES_DIR gives no home folder: each pool project is logged as skipped with no sweep, and the active project is still swept', () => {
  const { r, calls } = runScript({ AGENT_MANAGER_INSTANCES_DIR: 'apply' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[readmit-sweeps\] \/pipe\/A skipped: no home instances folder/);
  assert.match(r.stdout, /\[readmit-sweeps\] \/pipe\/B skipped: no home instances folder/);
  assert.deepEqual(sweeps(calls), ['conflict ACTIVE', 'defect ACTIVE']);
});

test('an empty pool list (or an unreadable one) still sweeps the active project in the same run', () => {
  const { r, calls } = runScript({ POOL_EMPTY: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sweeps(calls), ['conflict ACTIVE', 'defect ACTIVE']);
});

test('no AGENT_MANAGER_PIPELINE_DIR and no AGENT_MANAGER_REPO_ROOT: one line on stderr and exit 64', () => {
  const { r, calls } = runScript({ AGENT_MANAGER_PIPELINE_DIR: '' });
  assert.equal(r.status, 64);
  assert.match(r.stderr, /AGENT_MANAGER_PIPELINE_DIR/);
  assert.deepEqual(calls, []);
});

test('under start_singleton_bg a slow sweep does not block the caller, and a second start while the first runs starts nothing', () => {
  const made = makeSrc({ sleepMs: 8000 });
  const lock = path.join(made.dir, 'readmit.lock');
  const out = path.join(made.dir, 'readmit.log');
  const env = scrubbedEnv({ src: made.src, vars: { AGENT_MANAGER_SWEEP_POOL: 'false' } });
  const start = `start_singleton_bg ${JSON.stringify(lock)} ${JSON.stringify(out)} bash ${JSON.stringify(SCRIPT)}`;
  const script = `source ${JSON.stringify(LIB)}\n${start}\n${start}\n`;
  const t0 = Date.now();
  const r = spawnSync('bash', ['-c', script], { env, encoding: 'utf8', timeout: 20000 });
  const took = Date.now() - t0;
  assert.equal(r.status, 0, r.stderr);
  assert.ok(took < 8000, `two starts returned in ${took} ms while the conflict stub sleeps 8 s`);
  waitFor(made.log, () => sweeps(readCalls(made.log)).length >= 2, 'the conflict and defect sweeps');
  waitFor(made.log, () => fs.existsSync(path.join(made.dir, 'ended-conflict')) && fs.existsSync(path.join(made.dir, 'ended-defect')), 'the first copy ended');
  assert.deepEqual(sweeps(readCalls(made.log)), ['conflict ACTIVE', 'defect ACTIVE'], 'one run only, no second copy');
});
