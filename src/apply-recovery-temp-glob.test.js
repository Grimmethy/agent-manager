'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Verifies that checkDirtyState's leftover-temp sweep removes the exact `.candidate-<id>-temp`
// files writeCandidateDoc (src/atomic-apply-commit.js) creates, and leaves finals and unrelated
// files alone. Run: node --test src/apply-recovery-temp-glob.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkDirtyState } = require('./apply-recovery.js');

test('removes .candidate-*-temp leftovers, keeps final candidate and unrelated files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-recovery-temp-'));
  try {
    const id = 'bd-1795701344399-x';
    const leftover = path.join(dir, `.candidate-${id}-temp`);
    const finalPath = path.join(dir, `candidate-${id}.json`);
    const unrelated = path.join(dir, '.other-temp');
    fs.writeFileSync(leftover, '{}');
    fs.writeFileSync(finalPath, '{"id":"' + id + '"}');
    fs.writeFileSync(unrelated, 'x');

    checkDirtyState(dir);

    assert.strictEqual(fs.existsSync(leftover), false, 'leftover temp file should be removed');
    assert.strictEqual(fs.existsSync(finalPath), true, 'final candidate file should be preserved');
    assert.strictEqual(fs.existsSync(unrelated), true, 'unrelated .other-temp file should be preserved');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
