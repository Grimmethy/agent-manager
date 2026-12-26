'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const os = require('os');
const { cleanupAdhocWorktree } = require('./agentic-draft-common.js');

test('cleanupAdhocWorktree is a silent no-op when the worktree directory does not exist', () => {
  const missing = path.join(os.tmpdir(), `adhoc-missing-${process.pid}-${Date.now()}`);
  const errors = [];
  const origError = console.error;
  console.error = (...args) => { errors.push(args); };
  try {
    assert.doesNotThrow(() => cleanupAdhocWorktree(os.tmpdir(), missing, 'throwaway/adhoc-missing-test'));
  } finally {
    console.error = origError;
  }
  assert.equal(errors.length, 0, `expected no console.error output, got: ${JSON.stringify(errors)}`);
});
