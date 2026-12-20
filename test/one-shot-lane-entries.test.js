'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readOneShotEntries, oneShotDir } = require('../src/one-shot-lane-entries.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-'));
}

function writeEntry(dir, name, obj) {
  fs.writeFileSync(path.join(dir, name), typeof obj === 'string' ? obj : JSON.stringify(obj));
}

test('missing folder returns an empty list', () => {
  const dir = path.join(tmpDir(), 'does-not-exist');
  assert.deepEqual(readOneShotEntries({ AGENT_MANAGER_ONE_SHOT_DIR: dir }), { entries: [], skipped: [] });
});

test('one valid file gives worker-once<n> with provider cloud', () => {
  const dir = tmpDir();
  writeEntry(dir, 'carry-7.json', { taskClasses: ['overseer_carry'] });
  const { entries, skipped } = readOneShotEntries({ AGENT_MANAGER_ONE_SHOT_DIR: dir });
  assert.deepEqual(skipped, []);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, 'worker-once7');
  assert.equal(entries[0].provider, 'cloud');
  assert.equal(entries[0].cloud, true);
  assert.equal(entries[0].preempt, 'never');
  assert.deepEqual(entries[0].taskClasses, ['overseer_carry']);
  assert.equal(entries[0].contextTokens, 160000);
});

test('a file with no digits in its name uses its sorted position', () => {
  const dir = tmpDir();
  writeEntry(dir, 'alpha.json', {});
  writeEntry(dir, 'beta.json', {});
  const { entries } = readOneShotEntries({ AGENT_MANAGER_ONE_SHOT_DIR: dir });
  assert.deepEqual(entries.map((e) => e.id), ['worker-once1', 'worker-once2']);
});

test('malformed JSON is skipped with a reason', () => {
  const dir = tmpDir();
  writeEntry(dir, 'bad-1.json', '{ not json');
  writeEntry(dir, 'good-2.json', {});
  const { entries, skipped } = readOneShotEntries({ AGENT_MANAGER_ONE_SHOT_DIR: dir });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, 'worker-once2');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].file, 'bad-1.json');
  assert.match(skipped[0].reason, /^malformed-json/);
});

test('a file that fails validation is skipped with a reason', () => {
  const dir = tmpDir();
  writeEntry(dir, 'x-1.json', { preempt: 'always' });
  const { entries, skipped } = readOneShotEntries({ AGENT_MANAGER_ONE_SHOT_DIR: dir });
  assert.deepEqual(entries, []);
  assert.deepEqual(skipped, [{ file: 'x-1.json', reason: 'preempt-must-be-never' }]);
});

test('six valid files return five entries and one over-limit skip', () => {
  const dir = tmpDir();
  for (let i = 1; i <= 6; i++) writeEntry(dir, `item-${i}.json`, {});
  const { entries, skipped } = readOneShotEntries({ AGENT_MANAGER_ONE_SHOT_DIR: dir });
  assert.equal(entries.length, 5);
  assert.deepEqual(entries.map((e) => e.id), ['worker-once1', 'worker-once2', 'worker-once3', 'worker-once4', 'worker-once5']);
  assert.deepEqual(skipped, [{ file: 'item-6.json', reason: 'over-limit' }]);
});

test('non-json files and subdirectories are ignored', () => {
  const dir = tmpDir();
  writeEntry(dir, 'notes.txt', 'hello');
  fs.mkdirSync(path.join(dir, 'sub.json'));
  writeEntry(dir, 'ok-3.json', {});
  const { entries, skipped } = readOneShotEntries({ AGENT_MANAGER_ONE_SHOT_DIR: dir });
  assert.deepEqual(entries.map((e) => e.id), ['worker-once3']);
  assert.deepEqual(skipped.map((s) => s.file), ['sub.json']);
});

test('the default path is used when the env var is unset', () => {
  const home = tmpDir();
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const expected = path.join(home, '.local', 'state', 'agent-manager', 'one-shot-lanes');
    assert.equal(oneShotDir({}), expected);
    assert.deepEqual(readOneShotEntries({}), { entries: [], skipped: [] });
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }
});
