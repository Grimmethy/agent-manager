'use strict';

// Tests for src/implement-completeness.js -- pure helpers, no queue/task-store deps.
// Run: node --test test/implement-completeness.test.js
//
// Constraints: HOME and every state path set to temp dirs (see test-harness.md).
// This file only touches pure functions, so no temp dirs are needed -- but we set
// HOME anyway for consistency with the rest of the test suite.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');

// Set HOME to a temp dir for test isolation (required by other tests in the suite).
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'implement-completeness-test-'));
process.env.HOME = tmpHome;

const {
  extractRequiredPaths,
  extractChangedPaths,
  checkImplementCompleteness,
  hasEnvironmentEvidence,
  looksLikeDecompositionDraft,
} = require('../src/implement-completeness.js');

// Also verify BLOCKER_TYPE_RE includes incomplete-output (mutation check).
const { BLOCKER_TYPE_RE } = require('../src/agentic-draft-common.js');

describe('extractRequiredPaths', () => {
  test('parses formal "--- path ---" blocks', () => {
    const text = `FILES THIS TASK NAMES (read from the repo just now). These are your edit target(s) and/or the pattern(s) to mirror:

--- docs/adr/0024-triggers-not-polls.md ---
\`\`\`
# ADR-0024
\`\`\`

--- src/agentic-draft-common.js ---
\`\`\`
// code
\`\`\``;
    const paths = extractRequiredPaths(text);
    assert.deepEqual(paths, ['docs/adr/0024-triggers-not-polls.md', 'src/agentic-draft-common.js']);
  });

  test('returns empty array for null/undefined input', () => {
    assert.deepEqual(extractRequiredPaths(null), []);
    assert.deepEqual(extractRequiredPaths(undefined), []);
  });

  test('parses loose "Files:" list', () => {
    const text = `Files:
- src/foo.js
- src/bar.js
- test/baz.test.js`;
    const paths = extractRequiredPaths(text);
    assert.ok(paths.includes('src/foo.js'));
    assert.ok(paths.includes('src/bar.js'));
    assert.ok(paths.includes('test/baz.test.js'));
  });
});

describe('extractChangedPaths', () => {
  test('parses unified diff headers', () => {
    const diff = `diff --git a/src/foo.js b/src/foo.js
--- a/src/foo.js
+++ b/src/foo.js
@@ -1,3 +1,3 @@
-old
+new
diff --git a/src/bar.js b/src/bar.js
--- a/src/bar.js
+++ b/src/bar.js`;
    const paths = extractChangedPaths(diff);
    assert.deepEqual(paths, ['src/foo.js', 'src/bar.js']);
  });

  test('parses git diff --stat output', () => {
    const stat = ` src/foo.js  | 5 +++--
 src/bar.js  | 2 +-
 2 files changed, 4 insertions(+), 3 deletions(-)`;
    const paths = extractChangedPaths(stat);
    assert.deepEqual(paths, ['src/foo.js', 'src/bar.js']);
  });

  test('returns empty array for null/undefined input', () => {
    assert.deepEqual(extractChangedPaths(null), []);
    assert.deepEqual(extractChangedPaths(undefined), []);
  });
});

describe('checkImplementCompleteness', () => {
  test('returns complete: true when all required paths are produced', () => {
    const result = checkImplementCompleteness({
      required: ['src/foo.js', 'src/bar.js'],
      changed: ['src/foo.js', 'src/bar.js', 'test/baz.test.js'],
    });
    assert.equal(result.complete, true);
    assert.deepEqual(result.missing, []);
  });

  test('returns missing paths when some required paths are not produced', () => {
    const result = checkImplementCompleteness({
      required: ['src/foo.js', 'src/bar.js', 'test/baz.test.js'],
      changed: ['src/foo.js'],
    });
    assert.equal(result.complete, false);
    assert.deepEqual(result.missing.sort(), ['src/bar.js', 'test/baz.test.js'].sort());
  });

  test('returns complete: true when no required paths are declared', () => {
    const result = checkImplementCompleteness({
      required: [],
      changed: ['src/foo.js'],
    });
    assert.equal(result.complete, true);
  });

  test('handles suffix matching (a/src/foo.js matches required src/foo.js)', () => {
    const result = checkImplementCompleteness({
      required: ['src/foo.js'],
      changed: ['a/src/foo.js'],
    });
    assert.equal(result.complete, true);
  });
});

describe('hasEnvironmentEvidence', () => {
  test('returns true when summary contains failure phrases', () => {
    assert.equal(hasEnvironmentEvidence('Ollama connection refused', {}), true);
    assert.equal(hasEnvironmentEvidence('Command exited with code 1', {}), true);
    assert.equal(hasEnvironmentEvidence('Permission denied', {}), true);
  });

  test('returns true when tool log contains error', () => {
    assert.equal(hasEnvironmentEvidence('', { toolCallLog: [{ error: 'network timeout' }] }), true);
    assert.equal(hasEnvironmentEvidence('', { toolCallLog: [{ toolResult: 'Error: file not found' }] }), true);
  });

  test('returns false for normal summary', () => {
    assert.equal(hasEnvironmentEvidence('Implementation complete', {}), false);
    assert.equal(hasEnvironmentEvidence('', {}), false);
  });
});

describe('looksLikeDecompositionDraft', () => {
  test('returns true for "Preliminary size check" preamble', () => {
    assert.equal(looksLikeDecompositionDraft('Preliminary size check: this task is medium'), true);
  });

  test('returns true for RESOLUTION: decompose', () => {
    assert.equal(looksLikeDecompositionDraft('RESOLUTION: decompose'), true);
  });

  test('returns false for implementation report', () => {
    assert.equal(looksLikeDecompositionDraft('I edited src/foo.js and added tests'), false);
  });

  test('returns false for null/undefined input', () => {
    assert.equal(looksLikeDecompositionDraft(null), false);
    assert.equal(looksLikeDecompositionDraft(undefined), false);
  });
});

describe('BLOCKER_TYPE_RE mutation check', () => {
  test('includes incomplete-output in the alternation', () => {
    assert.ok(BLOCKER_TYPE_RE.test('BLOCKER-TYPE: incomplete-output'));
    assert.ok(BLOCKER_TYPE_RE.test('BLOCKER-TYPE: infra-error'));
    assert.ok(BLOCKER_TYPE_RE.test('BLOCKER-TYPE: design-question'));
    assert.ok(BLOCKER_TYPE_RE.test('BLOCKER-TYPE: budget-exhausted'));
  });

  test('matches case-insensitively', () => {
    assert.ok(BLOCKER_TYPE_RE.test('blocker-type: INCOMPLETE-OUTPUT'));
  });
});
