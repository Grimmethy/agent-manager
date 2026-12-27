'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const { resolveDraftBase } = require('../src/agentic-draft-common');

function createTempRepo() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-base-test-'));
  execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'ignore' });
  // Create initial commit on master
  fs.writeFileSync(path.join(tmpDir, 'README.md'), 'test');
  execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initial'], { cwd: tmpDir, stdio: 'ignore' });
  return tmpDir;
}

function createOriginRepo(sourceRepo) {
  const originDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-base-origin-'));
  execFileSync('git', ['clone', sourceRepo, originDir], { stdio: 'ignore' });
  // Make it bare
  execFileSync('git', ['remote', 'remove', 'origin'], { cwd: originDir, stdio: 'ignore' });
  return originDir;
}

test('resolveDraftBase prefers local master when ahead of origin', () => {
  const sourceDir = createTempRepo();
  const originDir = createOriginRepo(sourceDir);
  
  try {
    // Set up remote
    execFileSync('git', ['remote', 'add', 'origin', originDir], { cwd: sourceDir, stdio: 'ignore' });
    execFileSync('git', ['fetch', 'origin'], { cwd: sourceDir, stdio: 'ignore' });
    
    // Simulate code sync: move local master ahead
    fs.writeFileSync(path.join(sourceDir, 'synced.txt'), 'synced');
    execFileSync('git', ['add', '.'], { cwd: sourceDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'synced'], { cwd: sourceDir, stdio: 'ignore' });
    
    const base = resolveDraftBase('master', sourceDir);
    assert.equal(base, 'master', 'should use local master when ahead');
  } finally {
    fs.rmSync(originDir, { recursive: true, force: true });
    fs.rmSync(sourceDir, { recursive: true, force: true });
  }
});

test('resolveDraftBase falls back to origin/master when local master is not ahead', () => {
  const sourceDir = createTempRepo();
  const originDir = createOriginRepo(sourceDir);
  
  try {
    // Set up remote
    execFileSync('git', ['remote', 'add', 'origin', originDir], { cwd: sourceDir, stdio: 'ignore' });
    execFileSync('git', ['fetch', 'origin'], { cwd: sourceDir, stdio: 'ignore' });
    
    // Local master is at same point as origin (no sync yet)
    const base = resolveDraftBase('master', sourceDir);
    assert.equal(base, 'origin/master', 'should use origin/master when not ahead');
  } finally {
    fs.rmSync(originDir, { recursive: true, force: true });
    fs.rmSync(sourceDir, { recursive: true, force: true });
  }
});

test('resolveDraftBase falls back when local master does not exist', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-base-no-master-'));
  try {
    // Create a repo without a master branch
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    const base = resolveDraftBase('master', tmpDir);
    assert.equal(base, 'origin/master', 'should fall back when no master branch');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
