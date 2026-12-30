'use strict';

// Deterministic pre-flight test for checkCitedPaths -- no model, no queue, no network.
// Verifies the path-hallucination guard catches fabricated file paths before they reach
// needs-clarification, and passes candidates with real paths.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { checkCitedPaths, formatFabricatedReason } = require('../src/candidate-path-grounding.js');

function setupRepo() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-path-grounding-test-'));
  const repoRoot = path.join(tmpDir, 'repo');
  fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'src', 'real-file.js'), '// real file');
  fs.writeFileSync(path.join(repoRoot, 'package.json'), '{}');
  return { repoRoot, tmpDir };
}

test('checkCitedPaths: all paths exist -> nothing fabricated', () => {
  const { repoRoot } = setupRepo();
  const { fabricated } = checkCitedPaths('src/real-file.js, package.json', repoRoot);
  assert.equal(fabricated.length, 0, 'Test 1: all-real files should PASS');
});

test('checkCitedPaths: one fabricated path -> REJECT', () => {
  const { repoRoot } = setupRepo();
  const { fabricated } = checkCitedPaths('src/real-file.js, src/fake-file.js', repoRoot);
  assert.equal(fabricated.length, 1, 'Test 2: fabricated path should REJECT');
  assert.equal(fabricated[0].claimedPath, 'src/fake-file.js', 'Test 2: reason should name the fabricated path');
});

test('checkCitedPaths: all paths fabricated -> REJECT', () => {
  const { repoRoot } = setupRepo();
  const { fabricated } = checkCitedPaths('src/coordinator-sweep.js, am/character-autofill.js', repoRoot);
  assert.equal(fabricated.length, 2, 'Test 3: all-fabricated paths should REJECT');
  const claimed = fabricated.map((f) => f.claimedPath);
  assert.ok(claimed.includes('src/coordinator-sweep.js'), 'Test 3: reason should name src/coordinator-sweep.js');
  assert.ok(claimed.includes('am/character-autofill.js'), 'Test 3: reason should name am/character-autofill.js');
});

test('checkCitedPaths: no Files: line -> no-op', () => {
  const { repoRoot } = setupRepo();
  const { fabricated } = checkCitedPaths('', repoRoot);
  assert.equal(fabricated.length, 0, 'Test 4: empty line should PASS');
});

test('formatFabricatedReason: starts with classifier prefix', () => {
  const reason = formatFabricatedReason([{ claimedPath: 'src/a.js' }, { claimedPath: 'src/b.py' }]);
  assert.match(reason, /^fabricated file path\(s\): src\/a\.js, src\/b\.py\b/);
});
