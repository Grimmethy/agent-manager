'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { findUnlaunchedTriggers } = require('./unlaunched-workers.js');

const ROOT = path.join(path.sep, 'fake', 'p1');
const BIN = path.join(ROOT, 'bin');

// fs stub: readdirSync returns the listed names, or throws ENOENT for a directory not in the tree.
function fakeFs(tree) {
  return {
    readdirSync(dir) {
      if (!Object.prototype.hasOwnProperty.call(tree, dir)) {
        const e = new Error(`ENOENT: ${dir}`);
        e.code = 'ENOENT';
        throw e;
      }
      return tree[dir];
    },
  };
}

// git stub: records every call; returns `out`, or throws when `fail` is set. Never runs real git.
function fakeGit({ out = '2026-02-03T04:05:06+00:00\n', fail = false } = {}) {
  const calls = [];
  const git = (repoRoot) => (args) => {
    calls.push({ repoRoot, args });
    if (fail) throw new Error('fatal: not a git repository');
    return out;
  };
  return { git, calls };
}

const REG = path.join(ROOT, 'register.js');

test('a built trigger the watchdog does not launch is unlaunched; a launched one is not reported', () => {
  const { git } = fakeGit();
  const entries = [{ name: 'p1', registerPath: REG, enabled: true, watchdogScripts: ['bin/launched-trigger.js'] }];
  const fs2 = fakeFs({ [BIN]: ['launched-trigger.js', 'orphan-trigger.js', 'helper.js'] });
  const items = findUnlaunchedTriggers({ entries, fs: fs2, git });
  assert.deepEqual(items, [{ plugin: 'p1', script: 'orphan-trigger.js', state: 'unlaunched', since: '2026-02-03T04:05:06+00:00' }]);
});

test('a trigger in the watchdogScriptsOff map is off with its reason and since, and does not call git', () => {
  const { git, calls } = fakeGit();
  const entries = [{
    name: 'p1', registerPath: REG, enabled: true, watchdogScripts: [],
    watchdogScriptsOff: { 'bin/parked-trigger.js': { reason: 'parked by owner', since: '2026-01-01T00:00:00Z' } },
  }];
  const items = findUnlaunchedTriggers({ entries, fs: fakeFs({ [BIN]: ['parked-trigger.js'] }), git });
  assert.deepEqual(items, [{ plugin: 'p1', script: 'parked-trigger.js', state: 'off', since: '2026-01-01T00:00:00Z', reason: 'parked by owner' }]);
  assert.equal(calls.length, 0);
});

test('every trigger of a disabled entry is off with reason plugin disabled', () => {
  const { git } = fakeGit();
  const entries = [{ name: 'p1', registerPath: REG, enabled: false, watchdogScripts: ['bin/x-trigger.js'] }];
  const items = findUnlaunchedTriggers({ entries, fs: fakeFs({ [BIN]: ['x-trigger.js'] }), git });
  assert.deepEqual(items, [{ plugin: 'p1', script: 'x-trigger.js', state: 'off', since: '2026-02-03T04:05:06+00:00', reason: 'plugin disabled' }]);
});

test('a missing bin/ directory yields no triggers and does not throw', () => {
  const { git } = fakeGit();
  const entries = [{ name: 'p1', registerPath: REG, enabled: true, watchdogScripts: [] }];
  assert.deepEqual(findUnlaunchedTriggers({ entries, fs: fakeFs({}), git }), []);
});

test('.test.js files are not treated as triggers', () => {
  const { git } = fakeGit();
  const entries = [{ name: 'p1', registerPath: REG, enabled: true, watchdogScripts: [] }];
  const fs2 = fakeFs({ [BIN]: ['foo-trigger.test.js', 'bar-trigger.js'] });
  const items = findUnlaunchedTriggers({ entries, fs: fs2, git });
  assert.deepEqual(items.map((i) => i.script), ['bar-trigger.js']);
});

test('a failing git call gives since:null with sinceError and never throws', () => {
  const { git } = fakeGit({ fail: true });
  const entries = [{ name: 'p1', registerPath: REG, enabled: true, watchdogScripts: [] }];
  const items = findUnlaunchedTriggers({ entries, fs: fakeFs({ [BIN]: ['z-trigger.js'] }), git });
  assert.equal(items.length, 1);
  assert.equal(items[0].since, null);
  assert.match(items[0].sinceError, /not a git repository/);
});

test('empty git output gives since:null with no sinceError', () => {
  const { git } = fakeGit({ out: '\n' });
  const entries = [{ name: 'p1', registerPath: REG, enabled: true, watchdogScripts: [] }];
  const items = findUnlaunchedTriggers({ entries, fs: fakeFs({ [BIN]: ['z-trigger.js'] }), git });
  assert.equal(items[0].since, null);
  assert.equal('sinceError' in items[0], false);
});

test('git is asked for the add commit of bin/<script> inside the plugin root', () => {
  const { git, calls } = fakeGit();
  const entries = [{ name: 'p1', registerPath: REG, enabled: true, watchdogScripts: [] }];
  findUnlaunchedTriggers({ entries, fs: fakeFs({ [BIN]: ['z-trigger.js'] }), git });
  assert.deepEqual(calls[0], { repoRoot: ROOT, args: ['log', '--diff-filter=A', '--format=%cI', '-1', '--', path.join('bin', 'z-trigger.js')] });
});

test('CLI with an unreadable manifest prints an error and an empty items list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unlaunched-test-'));
  const bad = path.join(dir, 'plugins.json');
  fs.writeFileSync(bad, '{"not": "an array"}');
  const script = path.join(__dirname, 'unlaunched-workers.js');
  const out = execFileSync(process.execPath, [script, '--json', '--plugins', bad], { encoding: 'utf8' });
  const payload = JSON.parse(out);
  assert.deepEqual(payload.items, []);
  assert.match(payload.error, /^not an array/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CLI with a missing manifest prints an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unlaunched-test-'));
  const script = path.join(__dirname, 'unlaunched-workers.js');
  const out = execFileSync(process.execPath, [script, '--json', '--plugins', path.join(dir, 'absent.json')], { encoding: 'utf8' });
  const payload = JSON.parse(out);
  assert.deepEqual(payload.items, []);
  assert.match(payload.error, /^missing/);
  fs.rmSync(dir, { recursive: true, force: true });
});
