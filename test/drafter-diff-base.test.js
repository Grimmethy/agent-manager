'use strict';

// Test that a diff against the resolved base passes and a wrong-base diff is rejected.
// This verifies that the drafter's diff generator routes through resolveDraftBase.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Create a temporary git fixture with a master branch and origin
function createGitFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drafter-diff-base-test-'));
  
  // Initialize repo
  execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: tmpDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'pipe' });
  
  // Create initial commit on master
  fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'initial content\n');
  execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'initial'], { cwd: tmpDir, stdio: 'pipe' });
  
  // Create origin/master (simulated remote)
  const originDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drafter-diff-base-origin-'));
  execFileSync('git', ['init', '--bare'], { cwd: originDir, stdio: 'pipe' });
  
  // Add remote and push
  execFileSync('git', ['remote', 'add', 'origin', originDir], { cwd: tmpDir, stdio: 'pipe' });
  execFileSync('git', ['push', '-u', 'origin', 'master'], { cwd: tmpDir, stdio: 'pipe' });
  
  return { repoDir: tmpDir, originDir };
}

// Run precheckPatch logic inline (simplified version for testing)
function checkDiffAgainstBase(diff, worktree, baseRef) {
  try {
    // Create a temp index for the base ref
    const indexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-'));
    const indexFile = path.join(indexDir, 'index');
    
    // Read base tree into index
    execFileSync('git', ['read-tree', baseRef], { 
      cwd: worktree, 
      env: { ...process.env, GIT_INDEX_FILE: indexFile },
      stdio: ['ignore', 'pipe', 'pipe'] 
    });
    
    // Check if diff applies
    execFileSync('git', ['apply', '--cached', '--check', '-'], {
      cwd: worktree,
      env: { ...process.env, GIT_INDEX_FILE: indexFile },
      input: diff,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    
    fs.rmSync(indexDir, { recursive: true, force: true });
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e.stderr || e.message };
  }
}

test('resolveDraftBase is exported from agentic-draft-common.js', () => {
  const mod = require('../src/agentic-draft-common.js');
  assert.ok(typeof mod.resolveDraftBase === 'function', 'resolveDraftBase should be exported');
});

test('a diff generated against the resolved base passes the check', () => {
  const { repoDir, originDir } = createGitFixture();
  
  try {
    // Stub resolveDraftBase to return origin/master
    const originalResolveDraftBase = require('../src/agentic-draft-common.js').resolveDraftBase;
    require('../src/agentic-draft-common.js').resolveDraftBase = (mainBranch, repoRoot) => 'origin/master';
    
    try {
      // Import the actual capture function
      const { captureGroupBDiffInWorktree } = require('../src/group-b-worktree-diff.js');
      
      // Create a Group-B implementResponse that modifies file.txt
      const implementResponse = {
        type: 'single',
        action: 'edit',
        filePath: 'file.txt',
        find: 'initial content',
        replace: 'modified content'
      };
      
      // Call the actual function - it should use the stubbed resolveDraftBase
      const diff = captureGroupBDiffInWorktree({
        repoRoot: repoDir,
        pipelineDir: repoDir,
        implementResponse: JSON.stringify(implementResponse),
        worktreeSuffix: 'test-' + Date.now(),
        task: null // No grounding ref, so it uses resolveDraftBase
      });
      
      // Create a clone to check against
      const checkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drafter-diff-check-'));
      execFileSync('git', ['clone', repoDir, checkDir], { stdio: 'pipe' });
      
      try {
        // Check the diff against origin/master (the stubbed base)
        const result = checkDiffAgainstBase(diff, checkDir, 'origin/master');
        
        assert.strictEqual(result.ok, true, 'Diff should pass against the stubbed resolveDraftBase value');
      } finally {
        fs.rmSync(checkDir, { recursive: true, force: true });
      }
    } finally {
      // Restore original
      require('../src/agentic-draft-common.js').resolveDraftBase = originalResolveDraftBase;
    }
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(originDir, { recursive: true, force: true });
  }
});

test('a diff generated against a different base is rejected', () => {
  const { repoDir, originDir } = createGitFixture();
  
  try {
    // Stub resolveDraftBase to return origin/master
    const originalResolveDraftBase = require('../src/agentic-draft-common.js').resolveDraftBase;
    require('../src/agentic-draft-common.js').resolveDraftBase = (mainBranch, repoRoot) => 'origin/master';
    
    try {
      // Import the actual capture function
      const { captureGroupBDiffInWorktree } = require('../src/group-b-worktree-diff.js');
      
      // Create a Group-B implementResponse that modifies file.txt
      const implementResponse = {
        type: 'single',
        action: 'edit',
        filePath: 'file.txt',
        find: 'initial content',
        replace: 'modified content'
      };
      
      // Call the actual function - it should use the stubbed resolveDraftBase
      const diff = captureGroupBDiffInWorktree({
        repoRoot: repoDir,
        pipelineDir: repoDir,
        implementResponse: JSON.stringify(implementResponse),
        worktreeSuffix: 'test-' + Date.now(),
        task: null
      });
      
      // Create a different base branch with different content
      execFileSync('git', ['checkout', '-b', 'other-base'], { cwd: repoDir, stdio: 'pipe' });
      fs.writeFileSync(path.join(repoDir, 'file.txt'), 'different content\n');
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'different base'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['push', 'origin', 'other-base'], { cwd: repoDir, stdio: 'pipe' });
      
      // Create a clone to check against
      const checkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drafter-diff-check-'));
      execFileSync('git', ['clone', repoDir, checkDir], { stdio: 'pipe' });
      
      try {
        // Check the diff against origin/other-base (wrong base)
        const result = checkDiffAgainstBase(diff, checkDir, 'origin/other-base');
        
        assert.strictEqual(result.ok, false, 'Diff against wrong base should fail');
        assert.ok(
          result.reason.includes('the diff does not apply to the scratch worktree') || 
          result.reason.includes('patch does not apply'),
          `Expected rejection reason to mention diff not applying, got: ${result.reason}`
        );
      } finally {
        fs.rmSync(checkDir, { recursive: true, force: true });
      }
    } finally {
      // Restore original
      require('../src/agentic-draft-common.js').resolveDraftBase = originalResolveDraftBase;
    }
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(originDir, { recursive: true, force: true });
  }
});
