'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { rebuildStaleStackedBranch } = require('../src/lib/rebuildStaleStackedBranch');

test('rebuildStaleStackedBranch throws error naming failing step and conflicting paths', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebuild-test-'));
  const home = path.join(tmpDir, 'home');
  const gitDir = path.join(tmpDir, 'git');
  const workDir = path.join(tmpDir, 'work');
  
  fs.mkdirSync(home);
  fs.mkdirSync(gitDir);
  fs.mkdirSync(workDir);
  
  const calls = [];
  const run = (args) => {
    calls.push(args);
    const cmd = args[0];
    
    if (cmd === 'rev-parse') {
      return 'abc123def456';
    }
    
    if (cmd === 'branch') {
      return '';
    }
    
    if (cmd === 'push') {
      return '';
    }
    
    if (cmd === 'checkout') {
      return '';
    }
    
    if (cmd === 'rebase') {
      // Simulate rebase failure
      throw new Error('rebase failed');
    }
    
    if (cmd === 'cherry') {
      // Return one commit to cherry-pick
      return '+ abc123def456 Some commit message';
    }
    
    if (cmd === 'cherry-pick') {
      if (args.includes('--skip')) {
        return '';
      }
      // Simulate cherry-pick conflict
      throw new Error('conflict');
    }
    
    if (cmd === 'diff') {
      // Return conflicting paths
      return 'file1.txt\nfile2.txt';
    }
    
    if (cmd === 'merge') {
      // Simulate merge conflict in dry-run
      throw new Error('merge conflict');
    }
    
    return '';
  };
  
  try {
    rebuildStaleStackedBranch({ run, name: 'test-branch', remote: 'origin/test-branch', mainBranch: 'main' });
    assert.fail('Should have thrown');
  } catch (err) {
    const msg = err.message;
    assert.ok(msg.includes('cherry-pick failed:'), `Expected "cherry-pick failed:" in error, got: ${msg}`);
    assert.ok(msg.includes('conflicting paths:'), `Expected "conflicting paths:" in error, got: ${msg}`);
    assert.ok(msg.includes('file1.txt'), `Expected "file1.txt" in error, got: ${msg}`);
    assert.ok(msg.includes('file2.txt'), `Expected "file2.txt" in error, got: ${msg}`);
    assert.ok(!msg.includes('is based on a stale point'), `Should not contain generic stale message, got: ${msg}`);
  }
});

test('rebuildStaleStackedBranch throws error with no conflicting paths when dry-run fails', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebuild-test-'));
  const home = path.join(tmpDir, 'home');
  const gitDir = path.join(tmpDir, 'git');
  const workDir = path.join(tmpDir, 'work');
  
  fs.mkdirSync(home);
  fs.mkdirSync(gitDir);
  fs.mkdirSync(workDir);
  
  const calls = [];
  const run = (args) => {
    calls.push(args);
    const cmd = args[0];
    
    if (cmd === 'rev-parse') {
      return 'abc123def456';
    }
    
    if (cmd === 'branch') {
      return '';
    }
    
    if (cmd === 'push') {
      return '';
    }
    
    if (cmd === 'checkout') {
      return '';
    }
    
    if (cmd === 'rebase') {
      throw new Error('rebase failed');
    }
    
    if (cmd === 'cherry') {
      return '+ abc123def456 Some commit message';
    }
    
    if (cmd === 'cherry-pick') {
      if (args.includes('--skip')) {
        throw new Error('skip failed');
      }
      throw new Error('conflict');
    }
    
    if (cmd === 'diff') {
      // No conflicting paths reported
      return '';
    }
    
    if (cmd === 'merge') {
      throw new Error('merge conflict');
    }
    
    return '';
  };
  
  try {
    rebuildStaleStackedBranch({ run, name: 'test-branch', remote: 'origin/test-branch', mainBranch: 'main' });
    assert.fail('Should have thrown');
  } catch (err) {
    const msg = err.message;
    assert.ok(msg.includes('cherry-pick failed:'), `Expected "cherry-pick failed:" in error, got: ${msg}`);
    assert.ok(msg.includes('no conflicting paths reported'), `Expected "no conflicting paths reported" in error, got: ${msg}`);
  }
});
