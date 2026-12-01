'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { runDecomposeStructureCheck, REQUIRED_PREFIX, HUB_PIECE_PREFIX } = require('./decompose-structure-check.js');

const KEY = 'AGENT_MANAGER_DECOMPOSE_STRUCTURE_CHECK';
const saved = process.env[KEY];
afterEach(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
});

const VALID = 'RESOLUTION: decompose\n[{"title":"p1","rawText":"first piece"},{"title":"p2","rawText":"second piece"}]\nsplit because big';

test('a valid non-empty array of {title, rawText} passes (null)', () => {
  assert.equal(runDecomposeStructureCheck({}, VALID), null);
});

test('a valid array inside a fenced json block passes (null)', () => {
  const text = 'RESOLUTION: decompose\n```json\n[{"title":"p1","rawText":"first"}]\n```';
  assert.equal(runDecomposeStructureCheck({}, text), null);
});

test('prose-only decompose draft blocks with the required reason', () => {
  const v = runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n1. first thing\n2. second thing');
  assert.equal(v.verdict, 'blocked');
  assert.ok(v.reason.includes('Missing required sub-task JSON array'));
  assert.ok(v.reason.startsWith(REQUIRED_PREFIX));
});

test('malformed JSON blocks', () => {
  const v = runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n[{"title":"a","rawText":"b"');
  assert.equal(v.verdict, 'blocked');
  assert.ok(v.reason.includes('Missing required sub-task JSON array'));
});

test('an element missing rawText blocks', () => {
  const v = runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n[{"title":"a"}]');
  assert.equal(v.verdict, 'blocked');
  assert.ok(v.reason.includes('rawText'));
});

test('an empty array blocks', () => {
  const v = runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n[]');
  assert.equal(v.verdict, 'blocked');
  assert.ok(v.reason.includes('empty'));
});

test('a non-decompose resolution returns null even with a prose array', () => {
  const task = { adhocResolution: 'implemented' };
  assert.equal(runDecomposeStructureCheck(task, 'RESOLUTION: implemented\n1. did a thing'), null);
});

test('the kill switch set to false returns null', () => {
  process.env[KEY] = 'false';
  assert.equal(runDecomposeStructureCheck({}, 'RESOLUTION: decompose\n1. prose only'), null);
});

// --- the hub piece rule (feature 'a-piece-whose-work-already-exists-...', FF-2) ---
const HUB_KEY = 'AGENT_MANAGER_HUB_PIECE_NO_SPLIT';
const hubSaved = process.env[HUB_KEY];
afterEach(() => { if (hubSaved === undefined) delete process.env[HUB_KEY]; else process.env[HUB_KEY] = hubSaved; });

test('a piece of a hub (parentHub or promptContext.decomposedFrom) that answers decompose is bounced with a plain reason, even with a valid array', () => {
  for (const task of [{ id: 'HUB0994-02-x', parentHub: 'adhoc-hub-1796000000009' }, { id: 'p', promptContext: { rawText: 'x', decomposedFrom: 'adhoc-hub-1796000000009' } }, { id: 'q', adhocResolution: 'decompose', parentHub: 'adhoc-hub-1796000000009' }]) {
    const r = runDecomposeStructureCheck(task, VALID);
    assert.equal(r.verdict, 'blocked', JSON.stringify(task));
    assert.ok(r.reason.startsWith(HUB_PIECE_PREFIX));
    assert.match(r.reason, /piece of hub adhoc-hub-1796000000009/);
    assert.match(r.reason, /Build it as ONE change/);
    assert.match(r.reason, /RESOLUTION: no-changes-needed/);
  }
});

test('a task that is not a hub piece is judged by the structure rule as before; a hub piece that does not answer decompose is untouched', () => {
  assert.equal(runDecomposeStructureCheck({ id: 'plain' }, VALID), null);
  assert.equal(runDecomposeStructureCheck({ id: 'plain', promptContext: { rawText: 'x' } }, VALID), null);
  assert.ok(runDecomposeStructureCheck({ id: 'plain' }, 'RESOLUTION: decompose\nno array').reason.startsWith(REQUIRED_PREFIX));
  assert.equal(runDecomposeStructureCheck({ id: 'p', parentHub: 'h1' }, 'RESOLUTION: implemented\ndid it'), null);
  assert.equal(runDecomposeStructureCheck({ id: 'p', parentHub: 'h1', adhocResolution: 'implemented' }, VALID), null, 'a task stamped with another resolution is not a decompose draft');
  assert.equal(runDecomposeStructureCheck({ id: 'p', parentHub: '  ' }, VALID), null, 'a blank hub id is not a hub');
});

test('the kill switches: the hub rule alone, and the whole structure check', () => {
  const piece = { id: 'p', parentHub: 'h1' };
  process.env[HUB_KEY] = 'false';
  assert.equal(runDecomposeStructureCheck(piece, VALID), null, 'with the hub rule off a valid array passes again');
  delete process.env[HUB_KEY];
  process.env[KEY] = 'false';
  assert.equal(runDecomposeStructureCheck(piece, VALID), null);
});
