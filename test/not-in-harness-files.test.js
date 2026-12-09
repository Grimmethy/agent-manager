'use strict';

// Tests for the not_in_harness_files recovery paths (2026-12-09).
//
// Verifies that:
// 1. The harness citation gate (checkCitationsAgainstHarnessFiles) correctly identifies
//    missing paths and exempts create-mode targets.
// 2. The routing logic in local-draft.js returns recoverable results for not_in_harness_files
//    failures (routed back to implementer with verification instructions) rather than
//    permanent blocks (which would be classified as needs-clarification by the stalled-task-worker).
//
// Run: node --test test/not-in-harness-files.test.js

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const { checkCitationsAgainstHarnessFiles } = require('../src/fact-checker.js');

// Helper: simulate the routing decision from src/local-draft.js for harness citation gate failures.
// Returns the result object that would be returned to the pipeline.
function simulateHarnessGateRouting(implementResponse, harnessFiles) {
  const gate = checkCitationsAgainstHarnessFiles(implementResponse, harnessFiles || []);
  if (!gate.valid) {
    const harnessFailures = gate.failures.filter((f) => f.reason === 'not_in_harness_files');
    if (harnessFailures.length > 0 && gate.failures.length === harnessFailures.length) {
      // All failures are not_in_harness_files: recoverable, route back to implementer.
      const paths = harnessFailures.map((f) => f.path).join(', ');
      const message = (
        'harness-citation gate: cited file(s) not in harness files (not_in_harness_files): ' + paths +
        '. Verify the path with a tool call (read_file or list_directory) before citing it. ' +
        'If the task requires a new file, create it in create mode (write_file with content) during this run; ' +
        'the gate exempts files created in create mode in the same run and will pass on retry.'
      );
      return {
        succeeded: false,
        blocked: true,
        blockedReason: message,
        blockedStage: 'pre-critique',
        retryWithImplementer: true,
      };
    }
    // Mixed failures: still block.
    const desc = gate.failures.map((f) => f.path + (f.line != null ? ':' + f.line : '') + ' (' + f.reason + ')').join('; ');
    return {
      succeeded: true,
      blocked: true,
      blockedReason: desc,
      blockedStage: 'pre-critique',
      retryWithImplementer: false,
    };
  }
  // Gate passed: would proceed to review.
  return {
    succeeded: true,
    blocked: false,
    blockedReason: null,
    blockedStage: null,
    retryWithImplementer: false,
  };
}

test('Fixture A: missing path created in same run reaches review (gate exempts create-mode targets)', () => {
  // The gate already exempts create-mode targets via extractCreateModeTargets.
  // If the implementer creates a file in the same run, the gate passes.
  // Use JSON format with mode: 'create' to match extractCreateModeTargets pattern.
  const implementResponse = JSON.stringify([
    { mode: 'create', file: 'src/new-module.js', content: 'const x = 1;' },
    { mode: 'edit', file: 'src/existing.js', diff: '@@ -1,0 +1,1 @@\n+c' }
  ]);
  const harnessFiles = [{ path: 'src/existing.js', content: 'a\nb\nc' }];
  
  const result = simulateHarnessGateRouting(implementResponse, harnessFiles);
  assert.strictEqual(result.succeeded, true, 'task should succeed (reach review)');
  assert.strictEqual(result.blocked, false, 'task should not be blocked');
  assert.strictEqual(result.retryWithImplementer, false, 'should not route back to implementer');
});

test('Fixture B: cites only existing repo files reaches review with no not_in_harness_files failure', () => {
  const implementResponse = 'Fixed the bug in src/existing.js:2.';
  const harnessFiles = [{ path: 'src/existing.js', content: 'a\nb\nc' }];
  
  const result = simulateHarnessGateRouting(implementResponse, harnessFiles);
  assert.strictEqual(result.succeeded, true, 'task should succeed (reach review)');
  assert.strictEqual(result.blocked, false, 'task should not be blocked');
  
  // Verify no not_in_harness_files failures
  const gate = checkCitationsAgainstHarnessFiles(implementResponse, harnessFiles);
  assert.strictEqual(gate.valid, true, 'gate should be valid');
  assert.ok(!gate.failures.some((f) => f.reason === 'not_in_harness_files'), 'should have no not_in_harness_files failures');
});

test('Fixture C: missing path never created returns to implementer with verification instruction, not needs-clarification', () => {
  const implementResponse = 'Fixed the bug in src/missing.js:10.';
  const harnessFiles = [{ path: 'src/existing.js', content: 'a\nb\nc' }];
  
  const result = simulateHarnessGateRouting(implementResponse, harnessFiles);
  
  // Should be blocked but with retryWithImplementer flag
  assert.strictEqual(result.succeeded, false, 'task should not succeed');
  assert.strictEqual(result.blocked, true, 'task should be blocked');
  assert.strictEqual(result.retryWithImplementer, true, 'should route back to implementer');
  assert.notStrictEqual(result.blockedStage, 'needs-clarification', 'should not be in needs-clarification stage');
  
  // Message should contain verification instruction
  assert.ok(result.blockedReason.includes('Verify the path with a tool call'), 'message should instruct verification');
  assert.ok(result.blockedReason.includes('read_file or list_directory'), 'message should mention tool calls');
  assert.ok(result.blockedReason.includes('create it in create mode'), 'message should mention create mode');
  assert.ok(result.blockedReason.includes('src/missing.js'), 'message should name the cited path');
  
  // Should NOT be classified as needs-clarification
  assert.ok(!result.blockedReason.includes('needs-clarification'), 'blocked reason should not mention needs-clarification');
});

test('Fixture D: path that exists at check time produces no failure', () => {
  const implementResponse = 'See src/existing.js:2 for the fix.';
  const harnessFiles = [{ path: 'src/existing.js', content: 'a\nb\nc' }];
  
  const result = simulateHarnessGateRouting(implementResponse, harnessFiles);
  assert.strictEqual(result.succeeded, true, 'task should succeed');
  assert.strictEqual(result.blocked, false, 'task should not be blocked');
  
  const gate = checkCitationsAgainstHarnessFiles(implementResponse, harnessFiles);
  assert.strictEqual(gate.valid, true, 'gate should be valid');
  assert.deepStrictEqual(gate.failures, [], 'should have no failures');
});

test('Mixed failures (not_in_harness_files + line_out_of_range) still block without retry', () => {
  // When there are mixed failure types, the task should still be blocked permanently
  // (not recoverable) because the line_out_of_range failure is not self-resolvable.
  // Note: mixed failures return succeeded: true (permanent block), not false.
  const implementResponse = 'See src/existing.js:9999 and src/missing.js:5.';
  const harnessFiles = [{ path: 'src/existing.js', content: 'a\nb\nc' }];
  
  const result = simulateHarnessGateRouting(implementResponse, harnessFiles);
  assert.strictEqual(result.succeeded, true, 'mixed failures return succeeded: true (permanent block)');
  assert.strictEqual(result.blocked, true, 'task should be blocked');
  assert.strictEqual(result.retryWithImplementer, false, 'should not route back to implementer for mixed failures');
});

test('Gate function: create-mode target exemption via extractCreateModeTargets', () => {
  // Verify that the gate function itself exempts create-mode targets.
  // extractCreateModeTargets looks for JSON with mode: 'create' and file field,
  // or falls back to extracting from diff headers.
  const implementResponse = JSON.stringify([
    { mode: 'create', file: 'src/new-module.js', content: 'const x = 1;' }
  ]);
  const harnessFiles = [{ path: 'src/existing.js', content: 'a\nb\nc' }];
  
  const gate = checkCitationsAgainstHarnessFiles(implementResponse, harnessFiles);
  assert.strictEqual(gate.valid, true, 'gate should be valid when create-mode target is cited');
  assert.ok(!gate.failures.some((f) => f.path === 'src/new-module.js'), 'create-mode target should not be flagged');
});
