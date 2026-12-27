'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The watchdog's stale-pending scan used to copy the whole record into a new file named by its age on every tick, in a new temp folder per start (2026-12-14: 176149 files, 6.8 GB).
// These tests read the REAL lines out of queue-watcher.sh and run them in temp folders; no daemon is started.
// Run: node --test scripts/queue-watcher-stale-report.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const text = fs.readFileSync(path.join(__dirname, 'queue-watcher.sh'), 'utf8');

function between(from, to) {
  const a = text.indexOf(from);
  const b = text.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `found the block from ${from} to ${to}`);
  return text.slice(a, b);
}

const scan = () => between('    _pending_dir="$QUEUE_DIR/pending"', '    printf \'[watchdog] %s tick result');
const logSetup = () => text.split('\n').filter((l) => /^(HOME_LOGS=|mkdir -p "\$HOME_LOGS")/.test(l)).join('\n');

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-report-'));
  const pending = path.join(root, 'queue', 'pending');
  const logs = path.join(root, 'logs');
  fs.mkdirSync(pending, { recursive: true });
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(pending, 'task-a.json'), JSON.stringify({ id: 'task-a', promptContext: { rawText: 'x'.repeat(5000) } }));
  return { root, pending, logs };
}

function tick(w, staleSecs = -1, pathPrefix = '') {
  const script = `set -u\nQUEUE_DIR="${w.root}/queue"\nHOME_LOGS="${w.logs}"\nINSTANCE_ID=watchdog\nORC_STALE_SECS=${staleSecs}\nfor _once in 1; do\n${scan()}\nprintf 'stale=%d processed=%d\\n' "$stale_count" "$processed_count"\ndone\n`;
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 30000, env: pathPrefix ? { ...process.env, PATH: `${pathPrefix}:${process.env.PATH}` } : process.env });
  assert.equal(r.status, 0, r.stderr);
  return r;
}

const reports = (w) => fs.readdirSync(path.join(w.logs, 'stale')).sort();
const warnings = (r) => (r.stderr.match(/WARNING: task-a\.json is stale/g) || []).length;

test('two ticks over one stale task write one small entry and warn once; the tick still counts it', () => {
  const w = world();
  const first = tick(w);
  const entry = path.join(w.logs, 'stale', 'task-a.txt');
  const mtime = fs.statSync(entry).mtimeMs;
  const second = tick(w);
  assert.deepEqual(reports(w), ['task-a.txt']);
  const body = fs.readFileSync(entry, 'utf8');
  assert.equal(body.trimEnd().split('\n').length, 1, 'one line');
  assert.match(body, /^created=\d+ record=.*\/queue\/pending\/task-a\.json\n$/);
  assert.doesNotMatch(body, /xxxx/, 'the record is not copied');
  assert.equal(fs.statSync(entry).mtimeMs, mtime, 'not rewritten when nothing changed');
  assert.equal(warnings(first), 1);
  assert.equal(warnings(second), 0);
  assert.match(second.stdout, /stale=1 processed=0/);
});

test('a second stale task gets its own entry, and an entry that no longer matches its record is written and warned again', () => {
  const w = world();
  tick(w);
  fs.writeFileSync(path.join(w.pending, 'task-b.json'), '{"id":"task-b"}');
  tick(w);
  assert.deepEqual(reports(w), ['task-a.txt', 'task-b.txt']);
  fs.writeFileSync(path.join(w.logs, 'stale', 'task-a.txt'), 'created=1 record=old\n');
  const r = tick(w);
  assert.equal(warnings(r), 1);
  assert.match(fs.readFileSync(path.join(w.logs, 'stale', 'task-a.txt'), 'utf8'), /^created=\d\d+ record=.*task-a\.json\n$/);
});

test('a task that is not stale writes no entry', () => {
  const w = world();
  const r = tick(w, 86400);
  assert.match(r.stdout, /stale=0 processed=1/);
  assert.deepEqual(fs.readdirSync(path.join(w.logs, 'stale')), []);
});

const realTool = (name) => spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();

// Counts the stand-in programs (wc, stat, basename, cat, mkdir) started by one pass over `count` pending files.
function programStarts(count) {
  const w = world();
  for (let i = 1; i < count; i++) fs.writeFileSync(path.join(w.pending, `task-${i}.json`), '{"id":"x"}');
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-shim-'));
  const log = path.join(shim, 'starts.log');
  for (const name of ['wc', 'stat', 'basename', 'cat', 'mkdir']) {
    fs.writeFileSync(path.join(shim, name), `#!/bin/bash\necho ${name} >> ${JSON.stringify(log)}\nexec ${JSON.stringify(realTool(name))} "$@"\n`, { mode: 0o755 });
  }
  tick(w, -1, shim);
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length : 0;
}

test('one pass starts the same number of stand-in programs with 5 pending files as with 50', () => {
  const five = programStarts(5);
  const fifty = programStarts(50);
  assert.equal(fifty, five);
  assert.equal(five, 1, 'only the one mkdir');
});

test('file names with a space or a newline are read, reported and named without .json', () => {
  const w = world();
  fs.writeFileSync(path.join(w.pending, 'a b.json'), '{"id":"a b"}');
  fs.writeFileSync(path.join(w.pending, 'c\nd.json'), '{"id":"c"}');
  const r = tick(w);
  assert.match(r.stdout, /stale=3 processed=0/);
  assert.deepEqual(reports(w), ['a b.txt', 'c\nd.txt', 'task-a.txt']);
  assert.match(fs.readFileSync(path.join(w.logs, 'stale', 'a b.txt'), 'utf8'), /^created=\d+ record=.*\/queue\/pending\/a b\.json\n$/);
  assert.equal(r.stderr.split('WARNING:').length - 1, 3);
  assert.match(tick(w, 86400).stdout, /stale=0 processed=3/);
});

test('a mixed folder with an empty file gives the same counts, skips the empty file and prints no (ok) line', () => {
  const w = world();
  spawnSync('sleep', ['2']);
  fs.writeFileSync(path.join(w.pending, 'b c.json'), '{"id":"b"}');
  fs.writeFileSync(path.join(w.pending, 'empty.json'), '');
  const r = tick(w, 1);
  assert.match(r.stdout, /stale=1 processed=1/);
  assert.doesNotMatch(r.stderr, /\(ok\)/);
  assert.deepEqual(reports(w), ['task-a.txt']);
});

test('the watchdog log folder is the same one on every start, and no temp folder is made', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-home-'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-tmp-'));
  const start = (extra = {}) => {
    const r = spawnSync('bash', ['-c', `set -u\n${logSetup()}\nprintf '%s' "$HOME_LOGS"`], { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, ...extra } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const one = start();
  assert.equal(one, path.join(home, '.local/state/agent-manager/watchdog-logs'));
  assert.equal(start(), one);
  assert.equal(fs.statSync(one).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(tmp), []);
  const chosen = path.join(home, 'elsewhere');
  assert.equal(start({ AGENT_MANAGER_WATCHDOG_LOG_DIR: chosen }), chosen);
  assert.equal(fs.statSync(chosen).isDirectory(), true);
});

// Stand-ins for the per-file programs the old loop started; each run appends its name to a counter file, then runs the real program.
function countStarts(w) {
  const bin = path.join(w.root, 'bin');
  fs.mkdirSync(bin);
  const counter = path.join(w.root, 'starts.log');
  for (const name of ['wc', 'stat', 'basename', 'cat', 'mkdir']) {
    const real = spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(bin, name), `#!/bin/bash\necho ${name} >> '${counter}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  }
  tick(w, -1, bin);
  return fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').trim().split('\n').length : 0;
}

test('one pass starts the same number of programs with 5 pending files as with 50', () => {
  const small = world();
  for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(small.pending, `t${i}.json`), '{"id":"t"}');
  const big = world();
  for (let i = 0; i < 49; i++) fs.writeFileSync(path.join(big.pending, `t${i}.json`), '{"id":"t"}');
  assert.equal(countStarts(small), countStarts(big));
});

test('file names with a space or a newline are read, reported and named from the name', () => {
  const w = world();
  fs.writeFileSync(path.join(w.pending, 'a b.json'), '{"id":"a b"}');
  fs.writeFileSync(path.join(w.pending, 'c\nd.json'), '{"id":"c"}');
  const r = tick(w);
  assert.match(r.stdout, /stale=3 processed=0/);
  assert.deepEqual(reports(w), ['a b.txt', 'c\nd.txt', 'task-a.txt']);
  assert.ok(r.stderr.includes('WARNING: a b.json is stale'));
  assert.ok(r.stderr.includes('WARNING: c\nd.json is stale'));
  assert.ok(fs.readFileSync(path.join(w.logs, 'stale', 'c\nd.txt'), 'utf8').includes('/queue/pending/c\nd.json\n'));
});

test('an empty file is left out of both counts and gets no report; no (ok) line is printed', () => {
  const w = world();
  fs.writeFileSync(path.join(w.pending, 'empty.json'), '');
  fs.writeFileSync(path.join(w.pending, 'a b.json'), '{"id":"a b"}');
  const healthy = tick(w, 86400);
  assert.match(healthy.stdout, /stale=0 processed=2/);
  assert.doesNotMatch(healthy.stderr, /\(ok\)/);
  assert.deepEqual(reports(w), []);
  const stale = tick(w);
  assert.match(stale.stdout, /stale=2 processed=0/);
  assert.deepEqual(reports(w), ['a b.txt', 'task-a.txt']);
});
