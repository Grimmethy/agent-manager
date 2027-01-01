'use strict';

// Made-up index files only. The system index is written by the real writeSystemIndex, so the reader follows its format.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { machineCard } = require('./machine-card.js');
const { writeSystemIndex } = require('./system.js');

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-card-'));
  return { HOME: base, WIKI_INDEX_STATE_DIR: base };
}

function write(env, names, pagesByMachine) {
  const out = writeSystemIndex([], { env, fetch: false, machines: { names, pagesByMachine } });
  assert.equal(out.ok, true, out.reason);
}

test('a machine with pages shows its folder count and when, another says not indexed yet', () => {
  const env = setup();
  fs.writeFileSync(path.join(env.HOME, 'machine.md'), '# Machine\n\nFolders: 12. Files: 40. Last written: x.\n');
  fs.utimesSync(path.join(env.HOME, 'machine.md'), new Date('2026-05-01T00:00:00Z'), new Date('2026-05-01T00:00:00Z'));
  write(env, ['alpha', 'beta'], { alpha: ['machine.md'] });
  assert.deepEqual(machineCard(env), { state: 'known', rows: [
    { name: 'alpha', indexed: true, folders: 12, indexedAt: '2026-05-01T00:00:00.000Z' },
    { name: 'beta', indexed: false, folders: null, indexedAt: null },
  ] });
});

test('a linked machine whose page cannot be read has no count and no date', () => {
  const env = setup();
  write(env, ['alpha'], { alpha: ['machine.md'] });
  assert.deepEqual(machineCard(env).rows, [{ name: 'alpha', indexed: true, folders: null, indexedAt: null }]);
});

test('no system index, or one without machines, lists none', () => {
  const env = setup();
  assert.deepEqual(machineCard(env), { state: 'none' });
  assert.equal(writeSystemIndex([], { env, fetch: false }).ok, true);
  assert.deepEqual(machineCard(env), { state: 'none' });
});

test('rows end at the next heading and other lines are not machines', () => {
  const env = setup();
  fs.writeFileSync(path.join(env.HOME, 'system-index.md'), '# System index\n\n- [[machine|before]]\n\n## Machines\n\n- b -- not indexed yet since x\n\n## Not indexed\n\n- r -- not indexed yet since x\n');
  assert.deepEqual(machineCard(env).rows.map((r) => r.name), ['b']);
  fs.writeFileSync(path.join(env.HOME, 'system-index.md'), '## Machines\n\n## Not indexed\n');
  assert.deepEqual(machineCard(env), { state: 'none' });
});

test('an index that cannot be read is said', () => {
  const env = setup();
  fs.mkdirSync(path.join(env.HOME, 'system-index.md'));
  assert.equal(machineCard(env).state, 'unknown');
});

test('the card answer carries the machines', () => {
  const env = setup();
  write(env, ['beta'], {});
  const bin = path.join(env.HOME, 'wikilink-stub');
  fs.writeFileSync(bin, '#!/bin/sh\necho \'{"ok":true,"folders":[]}\'\n', { mode: 0o755 });
  const { card, config } = require('../wikilink-card.js');
  const repo = path.join(env.HOME, 'repo');
  const out = card(config({ ...env, WIKILINK_BIN: bin, WIKILINK_STATE_DIR: path.join(env.HOME, 'wl'), WIKILINK_MAP_REPO: repo, WIKILINK_SKILLS_DIR: path.join(env.HOME, 'skills') }));
  assert.equal(out.ok, true, out.detail);
  assert.deepEqual(out.machines.rows.map((r) => r.name), ['beta']);
});
