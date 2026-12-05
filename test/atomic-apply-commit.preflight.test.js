'use strict';

const { test } = require('node:test');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { writeCandidateDoc } = require('../src/atomic-apply-commit.js');

/**
 * Wrap child_process.execFile in a promise for use in tests.
 */
function execFilePromise(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

test('writeCandidateDoc rejects when git is not on PATH', async () => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hub1204-no-git-'));
  const originalPath = process.env.PATH;
  // Filter out any directory containing 'git' in its name.
  process.env.PATH = originalPath.split(path.delimiter)
    .filter(dir => !dir.split(path.sep).some(part => part === 'git'))
    .join(path.delimiter);

  let rejected = false;
  try {
    await writeCandidateDoc({ id: 'test-1', body: 'x' }, outputDir);
  } catch (err) {
    rejected = true;
    if (!/git/i.test(err.message)) {
      throw new Error(`expected error message to mention git, got: ${err.message}`);
    }
  } finally {
    process.env.PATH = originalPath;
  }

  if (!rejected) {
    throw new Error('expected writeCandidateDoc to reject');
  }

  // No file should exist in outputDir: the helper runs before any write.
  const entries = await fsp.readdir(outputDir);
  if (entries.length !== 0) {
    throw new Error(`expected no files in outputDir when git missing, got: ${JSON.stringify(entries)}`);
  }

  // Clean up temp directory.
  await fsp.rm(outputDir, { recursive: true, force: true });
});

test('writeCandidateDoc rejects when user.email is not configured', async () => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hub1204-no-email-'));

  try {
    // Initialize a repo so git config operates on it.
    await execFilePromise('git', ['init'], { cwd: outputDir });
    await execFilePromise('git', ['config', 'user.name', 'Test User'], { cwd: outputDir });
    // Set user.email to empty string explicitly. This ensures the test is reliable
    // regardless of whether the host has user.email in global/system config.
    // git config --get user.email will return empty string, which the helper catches.
    await execFilePromise('git', ['config', 'user.email', ''], { cwd: outputDir });

    let rejected = false;
    try {
      await writeCandidateDoc({ id: 'test-2', body: 'x' }, outputDir);
    } catch (err) {
      rejected = true;
      if (!/user\.email/i.test(err.message)) {
        throw new Error(`expected error message to mention user.email, got: ${err.message}`);
      }
    }

    if (!rejected) {
      throw new Error('expected writeCandidateDoc to reject');
    }

    // No candidate file should exist: the helper rejects before writeCandidateDoc writes.
    // We allow .git to exist (from git init), but no candidate-* files should be present.
    const entries = await fsp.readdir(outputDir);
    const candidateFiles = entries.filter(e => e.startsWith('candidate-'));
    if (candidateFiles.length !== 0) {
      throw new Error(`expected no candidate files in outputDir when user.email missing, got: ${JSON.stringify(candidateFiles)}`);
    }
  } finally {
    // Clean up temp directory even if test failed.
    try {
      await fsp.rm(outputDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

test('writeCandidateDoc succeeds when git is configured', async () => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hub1204-ok-'));

  try {
    await execFilePromise('git', ['init'], { cwd: outputDir });
    await execFilePromise('git', ['config', 'user.name', 'Test User'], { cwd: outputDir });
    await execFilePromise('git', ['config', 'user.email', 'test@example.com'], { cwd: outputDir });

    const result = await writeCandidateDoc({ id: 'test-3', body: 'payload-body' }, outputDir);
    if (!result || result.success !== true) {
      throw new Error(`expected { success: true }, got: ${JSON.stringify(result)}`);
    }

    // The candidate file should exist in outputDir.
    const entries = await fsp.readdir(outputDir);
    if (entries.length === 0) {
      throw new Error('expected at least one file in outputDir');
    }

    // Verify the candidate file contains the expected content.
    const candidateFile = entries.find(e => e.startsWith('candidate-') && e.endsWith('.json'));
    if (!candidateFile) {
      throw new Error(`expected a candidate-*.json file, got: ${JSON.stringify(entries)}`);
    }
    const content = await fsp.readFile(path.join(outputDir, candidateFile), 'utf8');
    if (!content.includes('test-3') || !content.includes('payload-body')) {
      throw new Error(`expected candidate file to contain id and body, got: ${content}`);
    }
  } finally {
    // Clean up temp directory even if test failed.
    try {
      await fsp.rm(outputDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});
