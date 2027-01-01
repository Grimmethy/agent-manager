'use strict';
require('../src/test-tmp-cleanup');

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run, defaultClient } = require('./watchman-trial.js');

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

// Stand-in watchman: records each stdin command list and answers from a fixed table.
// Any command not in the table answers with an error field, as real Watchman does.
function standInSource(logFile) {
  return `#!${process.execPath}
const fs = require('fs');
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(logFile)}, input.trim() + String.fromCharCode(10));
const cmd = JSON.parse(input);
const answers = {
  version: { version: '4.9.0' },
  'get-pid': { pid: process.pid },
  watch: { version: '4.9.0', watch: cmd[1], relative_path: null },
  'watch-list': { roots: [cmd[1]] },
  query: { clock: 'c2', is_fresh_instance: false, files: [] },
};
const answer = answers[cmd[0]] || { error: 'unknown command ' + cmd[0] };
process.stdout.write(JSON.stringify(answer));
`;
}

// Runs fn with a stand-in watchman first on PATH, so the default client never reaches real Watchman.
function withStandIn(fn) {
  const binDir = tempDir('wm-bin-');
  const log = path.join(binDir, 'calls.log');
  const script = path.join(binDir, 'watchman');
  fs.writeFileSync(script, standInSource(log));
  fs.chmodSync(script, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = binDir + path.delimiter + oldPath;
  try {
    return fn(log);
  } finally {
    process.env.PATH = oldPath;
  }
}

function withPathOnly(dir, fn) {
  const oldPath = process.env.PATH;
  process.env.PATH = dir;
  try {
    return fn();
  } finally {
    process.env.PATH = oldPath;
  }
}

function readSent(log) {
  return fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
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

test('an answer with an error field makes run() fail and leaves the clock file untouched', () => {
  const projectDir = tempDir('wm-proj-');
  const clockFile = path.join(tempDir('wm-clock-'), 'clock.json');
  const original = JSON.stringify({ clock: 'c1' });
  fs.writeFileSync(clockFile, original);
  const client = fakeClient({
    query: () => ({ error: 'failed to parse query: case_sensitive must be a boolean' }),
  });
  const r = run({ projectDir, clockFile, client });
  assert.equal(r.status, 1);
  assert.ok(r.lines.some((l) => l.includes('failed to parse query')), r.lines.join('\n'));
  assert.equal(fs.readFileSync(clockFile, 'utf8'), original);
});

test('the default client sends each command as a JSON array on stdin', () => {
  const projectDir = tempDir('wm-proj-');
  const clockFile = path.join(tempDir('wm-clock-'), 'clock.json');
  withStandIn((log) => {
    const r = run({ projectDir, clockFile });
    assert.equal(r.status, 0, r.lines.join('\n'));
    const sent = readSent(log);
    for (const cmd of sent) assert.ok(Array.isArray(cmd), `not a command list: ${JSON.stringify(cmd)}`);
    assert.deepEqual(sent.map((c) => c[0]), ['version', 'get-pid', 'watch-list', 'watch', 'query']);
  });
});

test('the default client never calls watch-project or debug-status, and watches exactly the folder given', () => {
  const projectDir = tempDir('wm-proj-');
  const clockFile = path.join(tempDir('wm-clock-'), 'clock.json');
  withStandIn((log) => {
    const r = run({ projectDir, clockFile });
    assert.equal(r.status, 0, r.lines.join('\n'));
    const names = readSent(log).map((c) => c[0]);
    assert.ok(!names.includes('watch-project'));
    assert.ok(!names.includes('debug-status'));
    assert.deepEqual(readSent(log).find((c) => c[0] === 'watch'), ['watch', projectDir]);
  });
});

test('a change made between two runs and left out of the answer is reported as missed', () => {
  const projectDir = tempDir('wm-proj-');
  fs.writeFileSync(path.join(projectDir, 'a.json'), '{}');
  const clockFile = path.join(tempDir('wm-clock-'), 'clock.json');

  const first = run({
    projectDir,
    clockFile,
    verify: true,
    client: fakeClient({ query: () => ({ clock: 'c1', is_fresh_instance: true, files: [] }) }),
  });
  assert.equal(first.status, 0, first.lines.join('\n'));

  fs.writeFileSync(path.join(projectDir, 'b.json'), '{}');
  const second = run({
    projectDir,
    clockFile,
    verify: true,
    client: fakeClient({
      query: (since) => {
        assert.equal(since, 'c1');
        return { clock: 'c2', is_fresh_instance: false, files: [] };
      },
    }),
  });
  assert.equal(second.status, 0, second.lines.join('\n'));
  assert.ok(second.lines.includes('missed: b.json'), second.lines.join('\n'));
});

test('default client: no watchman binary on PATH reads as not installed', () => {
  const empty = tempDir('wm-empty-');
  withPathOnly(empty, () => {
    assert.throws(() => defaultClient().version(), (err) => {
      assert.equal(err.message, 'Watchman is not installed');
      assert.equal(err.reason, 'not-installed');
      return true;
    });
  });
});

test('default client: a watchman that exits with an error reads as not running', () => {
  const binDir = tempDir('wm-fail-');
  const script = path.join(binDir, 'watchman');
  fs.writeFileSync(script, '#!/bin/sh\ncat > /dev/null\necho boom >&2\nexit 3\n');
  fs.chmodSync(script, 0o755);
  withPathOnly(`${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`, () => {
    assert.throws(() => defaultClient().version(), (err) => {
      assert.equal(err.message, 'Watchman is not running');
      assert.equal(err.reason, 'not-running');
      return true;
    });
  });
});

test('a missing clock file is a lost clock: full listing taken, no since sent', () => {
  const projectDir = tempDir('wm-proj-');
  fs.writeFileSync(path.join(projectDir, 'a.json'), '{}');
  const clockFile = path.join(tempDir('wm-clock-'), 'clock.json');
  const client = fakeClient({
    query: (since) => {
      assert.equal(since, undefined);
      return { clock: 'c1', is_fresh_instance: false, files: [] };
    },
  });
  const r = run({ projectDir, clockFile, client });
  assert.equal(r.status, 0, r.lines.join('\n'));
  assert.ok(r.lines.includes('clock lost: full listing taken (1 records)'), r.lines.join('\n'));
  assert.equal(r.fsCounts.readdir, 1);
});

test('an unparsable or clock-less clock file is treated as lost', () => {
  for (const content of ['not json', JSON.stringify({ clock: 5 })]) {
    const projectDir = tempDir('wm-proj-');
    fs.writeFileSync(path.join(projectDir, 'a.json'), '{}');
    const clockFile = path.join(tempDir('wm-clock-'), 'clock.json');
    fs.writeFileSync(clockFile, content);
    const client = fakeClient({ query: () => ({ clock: 'c1', is_fresh_instance: false, files: [] }) });
    const r = run({ projectDir, clockFile, client });
    assert.equal(r.status, 0, r.lines.join('\n'));
    assert.ok(r.lines.some((l) => l.startsWith('clock lost')), `${content}: ${r.lines.join('\n')}`);
    assert.equal(r.fsCounts.readdir, 1);
  }
});

test('verify reports the bytes read on the Watchman pid when /proc is available', { skip: !fs.existsSync('/proc/self/io') }, () => {
  const projectDir = tempDir('wm-proj-');
  const clockFile = path.join(tempDir('wm-clock-'), 'clock.json');
  fs.writeFileSync(clockFile, JSON.stringify({ clock: 'c1' }));
  const base = fakeClient({ query: () => ({ clock: 'c2', is_fresh_instance: false, files: [] }) });
  const client = { ...base, status() { return { pid: process.pid, memory: '1 kB', start: 'x', watches: 1 }; } };
  const r = run({ projectDir, clockFile, client, verify: true });
  assert.equal(r.status, 0, r.lines.join('\n'));
  assert.ok(r.io && typeof r.io.queryReadBytes === 'number', r.lines.join('\n'));
  assert.ok(r.lines.some((l) => l.includes('bytes read_bytes on watchman pid')), r.lines.join('\n'));
});

test('verify with no saved listing says it is not checked, and does not fail', () => {
  const projectDir = tempDir('wm-proj-');
  fs.writeFileSync(path.join(projectDir, 'a.json'), '{}');
  const clockFile = path.join(tempDir('wm-clock-'), 'clock.json');
  fs.writeFileSync(clockFile, JSON.stringify({ clock: 'c1' }));
  const client = fakeClient({
    query: (since) => {
      assert.equal(since, 'c1');
      return { clock: 'c2', is_fresh_instance: false, files: [] };
    },
  });
  const r = run({ projectDir, clockFile, client, verify: true });
  assert.equal(r.status, 0, r.lines.join('\n'));
  assert.ok(r.lines.includes('missed changes: not checked, no listing saved by the previous run'), r.lines.join('\n'));
});

test('verify with an unparsable saved listing says it is not checked, and does not fail', () => {
  const projectDir = tempDir('wm-proj-');
  fs.writeFileSync(path.join(projectDir, 'a.json'), '{}');
  const clockFile = path.join(tempDir('wm-clock-'), 'clock.json');
  fs.writeFileSync(clockFile, JSON.stringify({ clock: 'c1' }));
  fs.writeFileSync(`${clockFile}.listing.json`, 'not json');
  const client = fakeClient({
    query: (since) => {
      assert.equal(since, 'c1');
      return { clock: 'c2', is_fresh_instance: false, files: [] };
    },
  });
  const r = run({ projectDir, clockFile, client, verify: true });
  assert.equal(r.status, 0, r.lines.join('\n'));
  assert.ok(r.lines.includes('missed changes: not checked, no listing saved by the previous run'), r.lines.join('\n'));
});
