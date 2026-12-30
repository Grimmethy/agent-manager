'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeSystemIndex, systemIndexPath } = require('./system.js');

const NOW = '2026-06-01T00:00:00.000Z';
const OLD = '2025-05-05T00:00:00.000Z';
const now = () => NOW;

function setup(lastPages) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'system-index-'));
  if (lastPages) fs.writeFileSync(path.join(dir, 'machine-last-pages.json'), JSON.stringify(lastPages));
  return { WIKI_INDEX_STATE_DIR: dir };
}

function run(env, machines) {
  const out = writeSystemIndex([], { env, now, fetch: false, machines });
  assert.equal(out.ok, true, out.reason);
  return fs.readFileSync(systemIndexPath(env), 'utf8');
}

test('a machine row links its machine page', () => {
  const text = run(setup(null), { names: ['alpha'], pagesByMachine: { alpha: [{ path: 'a' }] } });
  assert.match(text, /^- \[\[machine\|alpha\]\]$/m);
});

test('a machine without pages shows not indexed yet with its since date', () => {
  const text = run(setup(null), { names: ['beta'], pagesByMachine: {} });
  assert.ok(text.includes(`- beta -- not indexed yet since ${NOW}`), text);
});

test('a machine that is off keeps its row and its stored last-pages date, not now', () => {
  const env = setup({ gamma: OLD });
  const text = run(env, { names: ['gamma'], pagesByMachine: {} });
  assert.ok(text.includes(`- gamma -- not indexed yet since ${OLD}`), text);
  assert.ok(!text.includes(NOW), text);
  const stored = JSON.parse(fs.readFileSync(path.join(env.WIKI_INDEX_STATE_DIR, 'machine-last-pages.json'), 'utf8'));
  assert.equal(stored.gamma, OLD);
});
