'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const { draftBaseBehind } = require('../src/draft-base-check');

function createTempRepo() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-health-test-'));
  execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'ignore' });
  // Create initial commit on master
  fs.writeFileSync(path.join(tmpDir, 'README.md'), 'test');
  execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initial'], { cwd: tmpDir, stdio: 'ignore' });
  return tmpDir;
}

function createSyncState(pipelineDir, sha) {
  const instancesDir = path.join(pipelineDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  fs.writeFileSync(
    path.join(instancesDir, 'code-sync-state.json'),
    JSON.stringify({ lastSyncedSha: sha })
  );
}

test('draftBaseBehind returns correct count for known gap', () => {
  const repoDir = createTempRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-health-pipeline-'));
  
  try {
    // Set up origin and fetch
    const originDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-health-origin-'));
    execFileSync('git', ['clone', repoDir, originDir], { stdio: 'ignore' });
    execFileSync('git', ['remote', 'remove', 'origin'], { cwd: originDir, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', originDir], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['fetch', 'origin'], { cwd: repoDir, stdio: 'ignore' });
    
    // Create 5 commits on local master (simulating sync)
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(path.join(repoDir, `file${i}.txt`), `content${i}`);
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', `sync${i}`], { cwd: repoDir, stdio: 'ignore' });
    }
    
    // Create sync state with the sha from before the sync
    const originMasterSha = execFileSync('git', ['rev-parse', 'origin/master'], { cwd: repoDir, encoding: 'utf8' }).trim();
    createSyncState(pipelineDir, originMasterSha);
    
    const result = draftBaseBehind({ repoRoot: repoDir, pipelineDir, threshold: 100 });
    assert.equal(result.behind, 5, 'should report 5 commits behind');
    assert.equal(result.ok, true, 'should be ok (within threshold)');
  } finally {
    fs.rmSync(pipelineDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('draftBaseBehind flags when behind exceeds threshold', () => {
  const repoDir = createTempRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-health-pipeline-'));
  
  try {
    // Set up origin and fetch
    const originDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-health-origin-'));
    execFileSync('git', ['clone', repoDir, originDir], { stdio: 'ignore' });
    execFileSync('git', ['remote', 'remove', 'origin'], { cwd: originDir, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', originDir], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['fetch', 'origin'], { cwd: repoDir, stdio: 'ignore' });
    
    // Create 150 commits on local master (exceeds default threshold of 100)
    for (let i = 0; i < 150; i++) {
      fs.writeFileSync(path.join(repoDir, `file${i}.txt`), `content${i}`);
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', `sync${i}`], { cwd: repoDir, stdio: 'ignore' });
    }
    
    // Create sync state with the sha from before the sync
    const originMasterSha = execFileSync('git', ['rev-parse', 'origin/master'], { cwd: repoDir, encoding: 'utf8' }).trim();
    createSyncState(pipelineDir, originMasterSha);
    
    const result = draftBaseBehind({ repoRoot: repoDir, pipelineDir, threshold: 100 });
    assert.equal(result.behind, 150, 'should report 150 commits behind');
    assert.equal(result.ok, false, 'should NOT be ok (exceeds threshold)');
  } finally {
    fs.rmSync(pipelineDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('draftBaseBehind falls back when no sync state', () => {
  const repoDir = createTempRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-health-pipeline-'));
  
  try {
    const result = draftBaseBehind({ repoRoot: repoDir, pipelineDir });
    assert.equal(result.ok, true, 'should be ok (fallback)');
    assert.equal(result.reason, 'no sync state, using origin/master');
  } finally {
    fs.rmSync(pipelineDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('draftBaseBehind returns null behind when no pipeline dir', () => {
  const result = draftBaseBehind({ repoRoot: '/tmp', pipelineDir: null });
  assert.equal(result.ok, false, 'should not be ok');
  assert.equal(result.behind, null, 'should be null');
});
