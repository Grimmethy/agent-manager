'use strict';
// The stall listener is started by the dead-process pass, first, and nowhere else in the watchdog. The structural tests read the scripts;
// the harness tests check start order and the single copy with stand-in commands, in temp folders that are removed afterwards.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repo = path.join(__dirname, '..');
const deadLoopFile = path.join(repo, 'scripts', 'lib', 'dead-process-loop.sh');
const watcherFile = path.join(repo, 'scripts', 'queue-watcher.sh');
const startLine = /start_singleton_bg.*stall-announcer\.js/;

// Runs a bash harness that sources the real start helper. Arguments: pidDir logsDir marker repo.
const sweepThenStart = `
pidDir="$1"; logsDir="$2"; marker="$3"; repo="$4"
export marker
. "$repo/scripts/lib/start-singleton-bg.sh"
lock="$pidDir/stall-announcer.lock"
log="$logsDir/stall-announcer.log"
start_singleton_bg "$lock" "$log" bash -c 'echo "standin started" >> "$marker"; exec sleep 37'
sleep 2
echo "sweep ended" >> "$marker"
`;

const twoStarts = `
pidDir="$1"; logsDir="$2"; marker="$3"; repo="$4"
export marker
. "$repo/scripts/lib/start-singleton-bg.sh"
lock="$pidDir/stall-announcer.lock"
log="$logsDir/stall-announcer.log"
start_singleton_bg "$lock" "$log" bash -c 'echo "standin started" >> "$marker"; exec sleep 37'
sleep 1
start_singleton_bg "$lock" "$log" bash -c 'echo "standin started" >> "$marker"; exec sleep 37'
sleep 1
`;

function tempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-start-'));
  const dirs = { root, pidDir: path.join(root, 'pid'), logsDir: path.join(root, 'logs'), marker: path.join(root, 'marker.txt') };
  fs.mkdirSync(dirs.pidDir);
  fs.mkdirSync(dirs.logsDir);
  return dirs;
}

function runHarness(script, dirs) {
  const r = spawnSync('bash', ['-c', script, 'harness', dirs.pidDir, dirs.logsDir, dirs.marker, repo], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
}

function standinProcesses() {
  const r = spawnSync('pgrep', ['-f', '^sleep 37$'], { encoding: 'utf8' });
  return r.stdout.trim().split('\n').filter(Boolean).length;
}

function cleanup(dirs) {
  spawnSync('pkill', ['-f', '^sleep 37$']);
  fs.rmSync(dirs.root, { recursive: true, force: true });
}

test('exactly one stall-announcer start line, and it is the first statement of dead_process_pass', () => {
  const loop = fs.readFileSync(deadLoopFile, 'utf8').split('\n');
  const watcher = fs.readFileSync(watcherFile, 'utf8').split('\n');
  const hits = [...loop, ...watcher].filter((l) => startLine.test(l));
  assert.equal(hits.length, 1);
  const fnStart = loop.findIndex((l) => /^dead_process_pass\(\) \{/.test(l));
  const hit = loop.findIndex((l) => startLine.test(l));
  assert.ok(fnStart >= 0, 'dead_process_pass is defined');
  assert.ok(hit > fnStart, 'the start line is inside dead_process_pass');
  for (const l of loop.slice(fnStart + 1, hit)) assert.match(l, /^\s*(#.*)?$/, `nothing but comments before the start: ${l}`);
});

test('queue-watcher.sh no longer starts the stall listener', () => {
  assert.doesNotMatch(fs.readFileSync(watcherFile, 'utf8'), /stall-announcer\.js/);
});

test('the listener starts before a blocking sweep ends', () => {
  const dirs = tempDirs();
  try {
    runHarness(sweepThenStart, dirs);
    const lines = fs.readFileSync(dirs.marker, 'utf8').trim().split('\n');
    assert.deepEqual(lines, ['standin started', 'sweep ended']);
  } finally {
    cleanup(dirs);
  }
});

test('a second start on the same lock starts nothing', () => {
  const dirs = tempDirs();
  try {
    runHarness(twoStarts, dirs);
    const lines = fs.readFileSync(dirs.marker, 'utf8').trim().split('\n');
    assert.deepEqual(lines, ['standin started']);
    assert.equal(standinProcesses(), 1);
  } finally {
    cleanup(dirs);
  }
});
