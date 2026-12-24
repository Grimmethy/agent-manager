'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const {
  extractSymbolFromClaim,
  checkSymbolInBaseBranch,
  verifySymbolClaims,
  applyVerification
} = require('./symbol-claim-verifier.js');

// Helper to create a temp git repo with a base branch
function createTestRepo() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'symbol-test-'));
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir);
  
  // Init repo
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
  
  // Create a file with a symbol
  const testFile = path.join(repoDir, 'test.py');
  fs.writeFileSync(testFile, 'def foo():\n    pass\n\ndef bar():\n    pass\n');
  
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'initial'], { cwd: repoDir, stdio: 'pipe' });
  
  // Create origin/master branch
  execFileSync('git', ['branch', '-M', 'master'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['branch', 'origin/master'], { cwd: repoDir, stdio: 'pipe' });
  
  return repoDir;
}

// Same repo as createTestRepo, but with only origin/main (no origin/master)
function createTestRepoMainOnly() {
  const repoDir = createTestRepo();
  execFileSync('git', ['branch', '-D', 'origin/master'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['branch', 'origin/main'], { cwd: repoDir, stdio: 'pipe' });
  return repoDir;
}

// Commit a file to the repo and move origin/master to that commit
function addBaseFile(repoDir, relPath, content) {
  const fullPath = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', `add ${relPath}`], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['branch', '-f', 'origin/master', 'HEAD'], { cwd: repoDir, stdio: 'pipe' });
}

test('extractSymbolFromClaim: extracts symbol from "references a non-existent" pattern', () => {
  const result = extractSymbolFromClaim("references a non-existent `foo` method");
  assert.equal(result, 'foo');
});

test('extractSymbolFromClaim: extracts symbol from "does not exist" pattern', () => {
  const result = extractSymbolFromClaim("the method `bar` does not exist in the class");
  assert.equal(result, 'bar');
});

test('extractSymbolFromClaim: returns null for non-matching text', () => {
  const result = extractSymbolFromClaim("the plan forbids timers");
  assert.equal(result, null);
});

test('checkSymbolInBaseBranch: returns found:true when symbol exists', () => {
  const repoDir = createTestRepo();
  try {
    const result = checkSymbolInBaseBranch(repoDir, 'foo', 'origin/master');
    assert.ok(result.found);
    assert.ok(result.evidence.length > 0);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('checkSymbolInBaseBranch: returns found:false when symbol absent', () => {
  const repoDir = createTestRepo();
  try {
    const result = checkSymbolInBaseBranch(repoDir, 'nonexistent_symbol_xyz', 'origin/master');
    assert.ok(!result.found);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('verifySymbolClaims: drops claims where symbol exists in base', () => {
  const repoDir = createTestRepo();
  try {
    const blockReasons = [
      "references a non-existent `foo` method on the client",
      "the plan forbids using timers"
    ];
    
    const { verifiedReasons, droppedClaims } = verifySymbolClaims(blockReasons, repoDir, 'origin/master');
    
    // First claim should be dropped (foo exists)
    assert.equal(verifiedReasons.length, 1);
    assert.equal(verifiedReasons[0], "the plan forbids using timers");
    
    // Dropped claims should be recorded
    assert.equal(droppedClaims.length, 1);
    assert.equal(droppedClaims[0].symbol, 'foo');
    assert.ok(droppedClaims[0].note.includes('dropped'));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('verifySymbolClaims: keeps claims where symbol is truly absent', () => {
  const repoDir = createTestRepo();
  try {
    const blockReasons = [
      "references a non-existent `nonexistent_symbol_xyz` method"
    ];
    
    const { verifiedReasons, droppedClaims } = verifySymbolClaims(blockReasons, repoDir, 'origin/master');
    
    // Claim should be kept (symbol doesn't exist)
    assert.equal(verifiedReasons.length, 1);
    assert.equal(droppedClaims.length, 0);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('applyVerification: clears verdict when all claims dropped', () => {
  const repoDir = createTestRepo();
  try {
    const task = {
      status: 'blocked',
      blockedReason: ["references a non-existent `foo` method"],
      id: 'test-123'
    };
    
    const result = applyVerification(task, repoDir, 'origin/master');
    
    assert.equal(result.verdict, 'approved');
    assert.equal(result.blockedReason, undefined);
    assert.ok(result.verificationNote);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('applyVerification: keeps block when claims survive', () => {
  const repoDir = createTestRepo();
  try {
    const task = {
      status: 'blocked',
      blockedReason: ["references a non-existent `nonexistent_symbol_xyz` method"],
      id: 'test-123'
    };
    
    const result = applyVerification(task, repoDir, 'origin/master');
    
    assert.equal(result.status, 'blocked');
    assert.equal(result.blockedReason.length, 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('verifySymbolClaims: two votes, one disproved, leaves the other as the refusal reason', () => {
  const repoDir = createTestRepo();
  try {
    const votes = [
      "references a non-existent `foo` method on the client",
      "the plan forbids using timers"
    ];
    const { verifiedReasons, droppedClaims } = verifySymbolClaims(votes, repoDir, 'origin/master');
    assert.deepEqual(verifiedReasons, ["the plan forbids using timers"]);
    assert.equal(droppedClaims.length, 1);
    assert.equal(droppedClaims[0].symbol, 'foo');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('verifySymbolClaims: one vote alone with a disproved name is dropped', () => {
  const repoDir = createTestRepo();
  try {
    const votes = ["references a non-existent `foo` method on the client"];
    const { verifiedReasons, droppedClaims } = verifySymbolClaims(votes, repoDir, 'origin/master');
    assert.deepEqual(verifiedReasons, []);
    assert.equal(droppedClaims.length, 1);
    assert.equal(droppedClaims[0].droppedText, votes[0]);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('verifySymbolClaims: drops only the sentence that rests on a disproved name', () => {
  const repoDir = createTestRepo();
  try {
    const votes = ["The plan forbids timers. references a non-existent `foo` method on the client."];
    const { verifiedReasons, droppedClaims } = verifySymbolClaims(votes, repoDir, 'origin/master');
    assert.deepEqual(verifiedReasons, ["The plan forbids timers."]);
    assert.equal(droppedClaims.length, 1);
    assert.equal(droppedClaims[0].droppedText, "references a non-existent `foo` method on the client.");
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('verifySymbolClaims: a single string vote is accepted', () => {
  const repoDir = createTestRepo();
  try {
    const { verifiedReasons, droppedClaims } = verifySymbolClaims("references a non-existent `foo` method on the client", repoDir, 'origin/master');
    assert.deepEqual(verifiedReasons, []);
    assert.equal(droppedClaims.length, 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('verifySymbolClaims: "function body is missing" with only a Docs/ prose match is kept', () => {
  const repoDir = createTestRepo();
  try {
    addBaseFile(repoDir, 'Docs/notes.md', 'The function body is present in the design notes.\n');
    const votes = ["function body is missing"];
    const { verifiedReasons, droppedClaims } = verifySymbolClaims(votes, repoDir, 'origin/master');
    assert.deepEqual(verifiedReasons, votes);
    assert.equal(droppedClaims.length, 0);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('verifySymbolClaims: an "in this file" claim is checked only in that file', () => {
  const repoDir = createTestRepo();
  try {
    addBaseFile(repoDir, 'other.py', 'def baz():\n    pass\n');
    const scopedVotes = ["function `baz` does not exist in this file test.py"];
    const scoped = verifySymbolClaims(scopedVotes, repoDir, 'origin/master');
    assert.deepEqual(scoped.verifiedReasons, scopedVotes);
    assert.equal(scoped.droppedClaims.length, 0);
    // Control: without the file scope, baz is found in other.py and the claim is dropped
    const unscoped = verifySymbolClaims(["function `baz` does not exist"], repoDir, 'origin/master');
    assert.equal(unscoped.droppedClaims.length, 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('verifySymbolClaims: a repo with only origin/main works', () => {
  const repoDir = createTestRepoMainOnly();
  try {
    const { verifiedReasons, droppedClaims } = verifySymbolClaims(["references a non-existent `foo` method"], repoDir);
    assert.deepEqual(verifiedReasons, []);
    assert.equal(droppedClaims.length, 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('verifySymbolClaims: with no base branch at all, the refusal is kept', () => {
  const repoDir = createTestRepo();
  try {
    execFileSync('git', ['branch', '-D', 'origin/master'], { cwd: repoDir, stdio: 'pipe' });
    const votes = ["references a non-existent `foo` method"];
    const { verifiedReasons, droppedClaims } = verifySymbolClaims(votes, repoDir);
    assert.deepEqual(verifiedReasons, votes);
    assert.equal(droppedClaims.length, 0);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('applyVerification: with no base branch, the block stays and the note says why', () => {
  const repoDir = createTestRepo();
  try {
    execFileSync('git', ['branch', '-D', 'origin/master'], { cwd: repoDir, stdio: 'pipe' });
    const task = {
      status: 'blocked',
      blockedReason: ["references a non-existent `foo` method"],
      id: 'test-123'
    };
    const result = applyVerification(task, repoDir);
    assert.equal(result.blockedReason.length, 1);
    assert.ok(result.verificationNote.includes('No base branch'));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
