'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for validateTargets and createTestPlan -- the create-field-aware missing-file
// check (HUB1182). Uses node:test; mirrors the layout of src/adhoc-mechanical-prechecks.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { validateTargets, createTestPlan } = require('../src/adhoc-mechanical-prechecks.js');

// --- Test fixture helpers ---

// Writes a small repo tree into a fresh temp directory and returns its absolute root.
function makeRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub1182-repo-'));
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return root;
}

// --- Tests: validateTargets ---

test('validateTargets: all targets exist -> valid true, empty missing', () => {
  const repo = makeRepo({ 'src/existing.js': 'module.exports = {};\\n' });
  const r = validateTargets([{ path: 'src/existing.js' }], repo);
  assert.equal(r.valid, true);
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.createSkipped, []);
});

test('validateTargets: non-existent file without create -> valid false, path in missing', () => {
  const repo = makeRepo({ 'src/existing.js': 'module.exports = {};\\n' });
  const r = validateTargets([{ path: 'src/phantom.js' }], repo);
  assert.equal(r.valid, false);
  assert.equal(r.missing.length, 1);
  assert.equal(r.missing[0].path, 'src/phantom.js');
});

test('validateTargets: create=true target is skipped, not reported as missing', () => {
  const repo = makeRepo({ 'src/existing.js': 'module.exports = {};\\n' });
  const r = validateTargets([{ path: 'src/lib/new-module.js', create: true }], repo);
  assert.equal(r.valid, true);
  assert.deepEqual(r.missing, []);
  assert.equal(r.createSkipped.length, 1);
  assert.equal(r.createSkipped[0].path, 'src/lib/new-module.js');
});

test('validateTargets: mixed targets -- create target passes, missing target fails', () => {
  const repo = makeRepo({ 'src/existing.js': 'module.exports = {};\\n' });
  const r = validateTargets(
    [
      { path: 'src/existing.js' },
      { path: 'src/lib/new-module.js', create: true },
      { path: 'src/phantom.js' },
    ],
    repo
  );
  assert.equal(r.valid, false);
  assert.equal(r.missing.length, 1);
  assert.equal(r.missing[0].path, 'src/phantom.js');
  assert.equal(r.createSkipped.length, 1);
  assert.equal(r.createSkipped[0].path, 'src/lib/new-module.js');
});

test('validateTargets: create=false explicitly still checks existence', () => {
  const repo = makeRepo({});
  const r = validateTargets([{ path: 'src/phantom.js', create: false }], repo);
  assert.equal(r.valid, false);
  assert.equal(r.missing.length, 1);
  assert.equal(r.missing[0].path, 'src/phantom.js');
});

test('validateTargets: default create is false (missing target without create field is flagged)', () => {
  const repo = makeRepo({});
  const r = validateTargets([{ path: 'src/phantom.js' }], repo);
  assert.equal(r.valid, false);
  assert.equal(r.missing.length, 1);
  assert.equal(r.missing[0].path, 'src/phantom.js');
});

test('validateTargets: absolute path works regardless of repo root', () => {
  const repo = makeRepo({});
  const existing = path.join(repo, 'src', 'real.js');
  fs.mkdirSync(path.dirname(existing), { recursive: true });
  fs.writeFileSync(existing, '// real\\n');
  const r = validateTargets([{ path: existing }], repo);
  assert.equal(r.valid, true);
  assert.deepEqual(r.missing, []);
});

test('validateTargets: invalid target (no path) returns valid false', () => {
  const repo = makeRepo({});
  const r = validateTargets([{ notPath: 'src/x.js' }], repo);
  assert.equal(r.valid, false);
});

test('validateTargets: empty targets array -> valid true', () => {
  const repo = makeRepo({});
  const r = validateTargets([], repo);
  assert.equal(r.valid, true);
  assert.deepEqual(r.missing, []);
});

test('validateTargets: subdirectory target exists -> valid true', () => {
  const repo = makeRepo({ 'src/lib/deep/file.js': 'module.exports = {};\\n' });
  const r = validateTargets([{ path: 'src/lib/deep/file.js' }], repo);
  assert.equal(r.valid, true);
  assert.deepEqual(r.missing, []);
});

// --- Tests: createTestPlan helper ---

test('createTestPlan: builds a plan object with targets and empty text', () => {
  const targets = [{ path: 'src/a.js' }, { path: 'src/b.js', create: true }];
  const plan = createTestPlan(targets);
  assert.deepEqual(plan.targets, targets);
  assert.equal(plan.text, '');
});

test('createTestPlan: defaults targets to empty array when called with no args', () => {
  const plan = createTestPlan();
  assert.deepEqual(plan.targets, []);
  assert.equal(plan.text, '');
});

test('createTestPlan: returns a new object each call (no shared mutation)', () => {
  const targets = [{ path: 'src/a.js' }];
  const a = createTestPlan(targets);
  const b = createTestPlan(targets);
  a.targets.push({ path: 'src/b.js' });
  assert.equal(b.targets.length, 1);
});

// --- Tests: HUB1181-01 scenario (new files with create marking) ---

test('HUB1181-01 scenario: all new files with create=true pass validateTargets', () => {
  // Scenario: a task wants to create src/utils/format-date.js and test/utils/format-date.test.js
  // as new files. Without create marking, both would be blocked as missing-file.
  const repo = makeRepo({ 'src/existing.js': 'module.exports = {};\\n' });
  const r = validateTargets(
    [
      { path: 'src/utils/format-date.js', create: true },
      { path: 'test/utils/format-date.test.js', create: true },
    ],
    repo
  );
  assert.equal(r.valid, true, 'HUB1181-01: all create targets should pass');
  assert.deepEqual(r.missing, []);
  assert.equal(r.createSkipped.length, 2);
});

test('HUB1181-01 scenario: same files WITHOUT create marking would be blocked', () => {
  // Confirm the inverse: without create, those same paths are flagged missing.
  const repo = makeRepo({ 'src/existing.js': 'module.exports = {};\\n' });
  const r = validateTargets(
    [
      { path: 'src/utils/format-date.js' },
      { path: 'test/utils/format-date.test.js' },
    ],
    repo
  );
  assert.equal(r.valid, false, 'HUB1181-01 inverse: missing targets without create must fail');
  assert.equal(r.missing.length, 2);
});
