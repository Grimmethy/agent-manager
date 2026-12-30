'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// scripts/launch.sh runs the plugin trigger pass (scripts/run-plugin-watchdog-scripts.sh) once at a start, detached, so the plugin drains come back without waiting for the
// watchdog's first tick. Runs the REAL block of launch.sh (between its markers) against a fixture scripts folder whose helper records how it was called, and pins where the
// block sits in the script.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LAUNCH = path.join(__dirname, 'launch.sh');
const SRC = fs.readFileSync(LAUNCH, 'utf8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-trigpass-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const BEGIN = '# --- plugin trigger pass (begin) ---';
const END = '# --- plugin trigger pass (end) ---';
const block = () => SRC.slice(SRC.indexOf(BEGIN), SRC.indexOf(END) + END.length);

// A fixture world: SCRIPT_DIR holds a stand-in helper that waits `helperSleep` seconds, then writes what it was given to `seen` (and fails if told to).
function world({ helperSleep = 0, helperExit = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(tmp, 'w-'));
  const scripts = path.join(root, 'scripts'); const logs = path.join(root, 'logs');
  fs.mkdirSync(scripts); fs.mkdirSync(logs);
  const seen = path.join(root, 'seen.txt');
  fs.writeFileSync(path.join(scripts, 'run-plugin-watchdog-scripts.sh'),
    `sleep ${helperSleep}\necho "helper output line"\nprintf '%s\\n%s\\n' "$HOME_LOGS" "$PACKAGE_SRC_DIR" > ${JSON.stringify(seen)}\nexit ${helperExit}\n`);
  const run = (env = {}) => {
    const script = `set -u\nSCRIPT_DIR=${JSON.stringify(scripts)}\nLOG_DIR=${JSON.stringify(logs)}\n${block()}\necho "AFTER=$?"\n`;
    const started = Date.now();
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, HOME: os.homedir(), ...env } });
    return { ...r, ms: Date.now() - started };
  };
  const waitSeen = () => { const end = Date.now() + 10000; while (!fs.existsSync(seen) && Date.now() < end) spawnSync('sleep', ['0.1']); return fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trim().split('\n') : null; };
  return { root, scripts, logs, seen, run, waitSeen, log: path.join(logs, 'launch-plugin-trigger-pass.log') };
}

test('launch.sh has the block, and it is found by its markers', () => {
  assert.ok(SRC.includes(BEGIN), 'launch.sh has no plugin trigger pass begin marker');
  assert.ok(SRC.indexOf(END) > SRC.indexOf(BEGIN), 'launch.sh has no plugin trigger pass end marker after the begin marker');
  assert.match(block(), /run-plugin-watchdog-scripts\.sh/);
});

test('the real block: runs the helper once with the variables the watchdog passes, says so, and sends its output to its own log', () => {
  const w = world();
  const r = w.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[launch\] plugin trigger pass started \(log: .*launch-plugin-trigger-pass\.log\)/);
  assert.doesNotMatch(r.stdout, /helper output line/);
  assert.deepEqual(w.waitSeen(), [w.logs, `${w.scripts}/../src`]);
  assert.match(fs.readFileSync(w.log, 'utf8'), /helper output line/);
});

test('the real block: an exported HOME_LOGS is passed on as it is', () => {
  const w = world();
  w.run({ HOME_LOGS: '/somewhere/else' });
  assert.deepEqual(w.waitSeen(), ['/somewhere/else', `${w.scripts}/../src`]);
});

test('the real block: detached -- the launch goes on at once while the helper is still running, and a failing helper does not fail it', () => {
  const w = world({ helperSleep: 3, helperExit: 7 });
  const r = w.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /AFTER=0/);
  assert.ok(r.ms < 2000, `the block took ${r.ms}ms: it waited for the helper`);
  assert.equal(fs.existsSync(w.seen), false, 'the helper had not finished when the block returned');
  assert.deepEqual(w.waitSeen(), [w.logs, `${w.scripts}/../src`]);   // and it did run to its end afterwards
});

test('the real block: AGENT_MANAGER_PLUGIN_WATCHDOG_SCRIPTS=off skips the pass and says so', () => {
  const w = world();
  const r = w.run({ AGENT_MANAGER_PLUGIN_WATCHDOG_SCRIPTS: 'off' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[launch\] plugin trigger pass skipped \(AGENT_MANAGER_PLUGIN_WATCHDOG_SCRIPTS=off\)/);
  spawnSync('sleep', ['0.5']);
  assert.equal(fs.existsSync(w.seen), false);
  assert.equal(fs.existsSync(w.log), false);
});

test('where the block sits: after the stopped marker is removed and after the watchdog is started, before the apply loop, and the helper it names exists', () => {
  const at = SRC.indexOf(BEGIN);
  assert.ok(SRC.indexOf('rm -f "${STATE_DIR}/pipeline-stopped"') > -1 && SRC.indexOf('rm -f "${STATE_DIR}/pipeline-stopped"') < at);
  assert.ok(SRC.indexOf('bash "${SCRIPT_DIR}/queue-watcher.sh" watchdog') > -1 && SRC.indexOf('bash "${SCRIPT_DIR}/queue-watcher.sh" watchdog') < at);
  assert.ok(SRC.indexOf('AGENT_MANAGER_INCLUDE_APPLY') > at);
  assert.equal(SRC.split(BEGIN).length, 2, 'the block appears once');
  assert.ok(fs.existsSync(path.join(__dirname, 'run-plugin-watchdog-scripts.sh')));
  assert.doesNotMatch(block(), /flock|start_singleton_bg \S/);   // no lock: a drain started by a trigger would inherit and hold it
});
