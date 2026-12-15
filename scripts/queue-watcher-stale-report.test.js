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

function tick(w, staleSecs = -1) {
  const script = `set -u\nQUEUE_DIR="${w.root}/queue"\nHOME_LOGS="${w.logs}"\nINSTANCE_ID=watchdog\nORC_STALE_SECS=${staleSecs}\nfor _once in 1; do\n${scan()}\nprintf 'stale=%d processed=%d\\n' "$stale_count" "$processed_count"\ndone\n`;
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 30000 });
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
  assert.equal(fs.existsSync(path.join(w.logs, 'stale')), false);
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
