'use strict';

// Deterministic pre-flight test for validatePathsBeforeFiling -- no model, no queue, no network.
// Verifies the path-hallucination guard archives candidates with fabricated Files: lines
// BEFORE they reach needs-clarification, and passes candidates with real paths.

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { validatePathsBeforeFiling } = require('../src/sdk/candidate-fulfillment.js');

// Create a temp repo with known files
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'path-grounding-test-'));
const repoRoot = path.join(tmpDir, 'repo');
fs.mkdirSync(repoRoot, { recursive: true });
fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
fs.writeFileSync(path.join(repoRoot, 'src', 'real-file.js'), '// real file');
fs.writeFileSync(path.join(repoRoot, 'package.json'), '{}');

const REPO = repoRoot;

// Test 1: All paths exist -> PASS (null)
{
  const section = '### AC-1 · Test\nFiles: src/real-file.js, package.json\nProblem: x\nSolution: y';
  const result = validatePathsBeforeFiling({ section, repoRoot: REPO });
  assert.strictEqual(result, null, 'Test 1: all-real files should PASS (null)');
}

// Test 2: One fabricated path -> REJECT (archiveReason)
{
  const section = '### AC-2 · Test\nFiles: src/real-file.js, src/fake-file.js\nProblem: x\nSolution: y';
  const result = validatePathsBeforeFiling({ section, repoRoot: REPO });
  assert.ok(result && result.archiveReason, 'Test 2: fabricated path should REJECT');
  assert.ok(result.archiveReason.includes('fabricated file path(s)'), 'Test 2: reason should mention fabricated paths');
}

// Test 3: All paths fabricated -> REJECT
{
  const section = '### AC-3 · Test\nFiles: src/coordinator-sweep.js, am/character-autofill.js\nProblem: x\nSolution: y';
  const result = validatePathsBeforeFiling({ section, repoRoot: REPO });
  assert.ok(result && result.archiveReason, 'Test 3: all-fabricated paths should REJECT');
  assert.ok(result.archiveReason.includes('src/coordinator-sweep.js'), 'Test 3: reason should name the fabricated path');
}

// Test 4: No Files: line -> PASS (null)
{
  const section = '### AC-4 · Test\nProblem: x\nSolution: y';
  const result = validatePathsBeforeFiling({ section, repoRoot: REPO });
  assert.strictEqual(result, null, 'Test 4: no Files: line should PASS (null)');
}

// Test 5: One real, one fabricated -> REJECT (any fabricated fails)
{
  const section = '### AC-5 · Test\nFiles: src/real-file.js, src/does-not-exist.js\nProblem: x\nSolution: y';
  const result = validatePathsBeforeFiling({ section, repoRoot: REPO });
  assert.ok(result && result.archiveReason, 'Test 5: any fabricated should REJECT');
}

// Cleanup
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log('All path-grounding tests passed.');
