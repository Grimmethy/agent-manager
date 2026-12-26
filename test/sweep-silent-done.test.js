'use strict';

// Fixture-only tests. Every state path is a fresh temp directory, and HOME is redirected
// to a temp directory too. No test reaches the Ollama host or a live pipeline directory.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-silent-done-home-'));
process.env.HOME = tmpHome;

const { findSilentDone, classifySilentDone, listSilentDone } = require('../src/sweep-silent-done.js');

test('decompose record with no build output is returned', () => {
  const ids = findSilentDone([{ id: 'T-1', adhocResolution: 'decompose', rawDiff: '', history: [] }]);
  assert.deepEqual(ids, ['T-1']);
});

test('question record with no build output is returned', () => {
  const ids = findSilentDone([{ id: 'Q-1', adhocResolution: 'question', history: [] }]);
  assert.deepEqual(ids, ['Q-1']);
});

test('question recorded via draftType is returned', () => {
  const ids = findSilentDone([{ id: 'Q-2', draftType: 'question' }]);
  assert.deepEqual(ids, ['Q-2']);
});

test('decompose record with a non-empty rawDiff is not returned', () => {
  const ids = findSilentDone([{ id: 'T-2', adhocResolution: 'decompose', rawDiff: 'diff --git a/x b/x\n' }]);
  assert.deepEqual(ids, []);
});

test('decompose record with an applied history entry is not returned', () => {
  const ids = findSilentDone([{ id: 'T-3', adhocResolution: 'decompose', history: [{ stage: 'applied', detail: 'branch-x' }] }]);
  assert.deepEqual(ids, []);
});

test('implemented record is not returned', () => {
  const ids = findSilentDone([{ id: 'T-4', adhocResolution: 'implemented', rawDiff: '' }]);
  assert.deepEqual(ids, []);
});

test('malformed record is reported as unknown, not dropped', () => {
  const out = classifySilentDone([null, { id: 'T-5', __unreadable: true }]);
  assert.deepEqual(out.silent, []);
  assert.deepEqual(out.unknown.map((u) => u.id), ['#0', 'T-5']);
});

test('listSilentDone reads queue/done and leaves the files untouched', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-silent-done-root-'));
  const done = path.join(root, 'queue', 'done');
  fs.mkdirSync(done, { recursive: true });
  const silentFile = path.join(done, 'T-9.json');
  fs.writeFileSync(silentFile, JSON.stringify({ id: 'T-9', adhocResolution: 'decompose' }));
  fs.writeFileSync(path.join(done, 'T-10.json'), JSON.stringify({ id: 'T-10', adhocResolution: 'implemented', rawDiff: 'x' }));
  fs.writeFileSync(path.join(done, 'T-11.json'), '{not json');
  const before = fs.readFileSync(silentFile, 'utf8');

  const out = listSilentDone(root);

  assert.deepEqual(out.silent, ['T-9']);
  assert.deepEqual(out.unknown.map((u) => u.id), ['T-11']);
  assert.equal(fs.readFileSync(silentFile, 'utf8'), before);
});

test('listSilentDone returns nothing when queue/done does not exist', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-silent-done-empty-'));
  assert.deepEqual(listSilentDone(root), { silent: [], unknown: [] });
});
