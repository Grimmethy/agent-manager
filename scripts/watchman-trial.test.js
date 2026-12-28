'use strict';
require('../src/test-tmp-cleanup');

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('./watchman-trial.js');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Fake client: records every call so a test can prove which Watchman requests were made.
function fakeClient(over = {}) {
  const calls = [];
  return {
    calls,
    version() {
      calls.push('version');
      if (over.version) over.version();
    },
    status() {
      calls.push('status');
      return { pid: null, memory: '12 MB', start: '2026-12-27T00:00:00Z', watches: 1 };
    },
    watchProject(dir) {
      calls.push('watch');
      return { watch: dir };
    },
    query(root, since) {
      calls.push('query');
      return over.query(since);
    },
  };
}

test('new, changed, moved and removed records are all named', () => {
  const projectDir = tempDir('wm-proj-');
  const clockFile = path.join(tempDir('wm-clock-'), 'clock.json');
  fs.writeFileSync(clockFile, JSON.stringify({ clock: 'c1' }));
  const client = fakeClient({
    query: (since) => {
      assert.equal(since, 'c1');
      return {
        clock: 'c2',
        is_fresh_instance: false,
        files: [
          { name: 'new-record.json', exists: true, new: true },
          { name: 'changed-record.json', exists: true, new: false },
          { name: 'moved-to.json', exists: true, new: true, renamed_from: 'moved-from.json' },
          { name: 'moved-from.json', exists: false, new: false },
          { name: 'removed-record.json', exists: false, new: false },
        ],
      };
    },
  });
  const r = run({ projectDir, clockFile, client });
  assert.equal(r.status, 0, r.lines.join('\n'));
  const out = r.lines.join('\n');
  for (const name of ['new-record.json', 'changed-record.json', 'moved-to.json', 'moved-from.json', 'removed-record.json']) {
    assert.ok(out.includes(name), `output does not name ${name}`);
  }
  assert.equal(JSON.parse(fs.readFileSync(clockFile, 'utf8')).clock, 'c2');
});

test('a lost clock gives one full listing and says so; the next run with the stored clock takes none', () => {
  const projectDir = tempDir('wm-proj-');
  fs.writeFileSync(path.join(projectDir, 'a.json'), '{}');
  fs.writeFileSync(path.join(projectDir, 'b.json'), '{}');
  const clockFile = path.join(tempDir('wm-clock-'), 'clock.json');

  const lost = fakeClient({ query: () => ({ clock: 'c1', is_fresh_instance: true, files: [] }) });
  const first = run({ projectDir, clockFile, client: lost });
  assert.equal(first.status, 0, first.lines.join('\n'));
  assert.ok(first.lines.includes('clock lost: full listing taken (2 records)'));
  assert.equal(first.fsCounts.readdir, 1);
  assert.equal(JSON.parse(fs.readFileSync(clockFile, 'utf8')).clock, 'c1');

  const next = fakeClient({
    query: (since) => {
      assert.equal(since, 'c1');
      return { clock: 'c2', is_fresh_instance: false, files: [] };
    },
  });
  const second = run({ projectDir, clockFile, client: next });
  assert.equal(second.status, 0, second.lines.join('\n'));
  assert.equal(second.fsCounts.readdir, 0);
  assert.ok(!second.lines.some((l) => l.includes('clock lost')));
});

test('Watchman not running: prints it, exits non-zero, makes no watch or query request, writes no clock file', () => {
  const projectDir = tempDir('wm-proj-');
  const clockFile = path.join(tempDir('wm-clock-'), 'clock.json');
  const client = fakeClient({
    version: () => {
      throw new Error('Watchman is not running');
    },
  });
  const r = run({ projectDir, clockFile, client });
  assert.equal(r.status, 1);
  assert.ok(r.lines.includes('Watchman is not running'));
  assert.deepEqual(client.calls, ['version']);
  assert.equal(fs.existsSync(clockFile), false);
});

test('Watchman not installed: prints it, exits non-zero, makes no watch or query request, writes no clock file', () => {
  const projectDir = tempDir('wm-proj-');
  const clockFile = path.join(tempDir('wm-clock-'), 'clock.json');
  const client = fakeClient({
    version: () => {
      throw new Error('Watchman is not installed');
    },
  });
  const r = run({ projectDir, clockFile, client });
  assert.equal(r.status, 1);
  assert.ok(r.lines.includes('Watchman is not installed'));
  assert.deepEqual(client.calls, ['version']);
  assert.equal(fs.existsSync(clockFile), false);
});
