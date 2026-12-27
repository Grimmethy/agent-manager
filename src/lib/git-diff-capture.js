'use strict';

// Captures a git diff by letting git write it to a file (`git diff --output=<file>`)
// instead of reading it from stdout. Stdout capture into a capped buffer fails with
// ENOBUFS on large diffs; writing to a file has no such cap. The file is read back
// as utf8 and removed in a finally block, so nothing is left behind on success or failure.

const fs = require('fs');
const { spawnSync } = require('child_process');

function captureWorktreeDiff({ worktree, revArgs = [], outFile, timeoutMs }) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('captureWorktreeDiff: timeoutMs must be a positive number');
  }
  try {
    const argv = ['-C', worktree, 'diff', `--output=${outFile}`, ...revArgs];
    const result = spawnSync('git', argv, { encoding: 'utf8', timeout: timeoutMs });
    const stderr = String(result.stderr || '').trim();
    if (result.error) {
      throw new Error(`git diff could not run: ${result.error.message}${stderr ? ` (stderr: ${stderr})` : ''}`);
    }
    if (result.status !== 0) {
      throw new Error(`git diff exited with status ${result.status}: ${stderr}`);
    }
    return fs.readFileSync(outFile, 'utf8');
  } finally {
    fs.rmSync(outFile, { force: true });
  }
}

module.exports = { captureWorktreeDiff };
