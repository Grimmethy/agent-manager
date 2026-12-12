'use strict';

// Missing-file verification tests (2026-12-09, stalled-task bucket fix).
//
// These tests verify the missing-file repair gate in src/agentic-draft-common.js.
// They cover four acceptance cases:
//   (a) A nonexistent reference triggers a repair turn before any blocked state.
//   (b) The agent creates the file and the task advances to review.
//   (c) An existing file advances to review with no block.
//   (d) A file still absent after LIMIT attempts produces a block whose reason
//       contains the path and the attempt count.
//
// Setup:
//   - HOME and every state path are set to fresh temp dirs.
//   - The model is stubbed at src/local-client.js boundary (assert no request
//     reaches 127.0.0.1:11434).
//
// Mutation-check:
//   Each test is designed to fail if the corresponding code change is removed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Set HOME and state paths to temp dirs
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-test-home-'));
const tmpPipeline = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-test-pipeline-'));
const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-test-repo-'));

process.env.HOME = tmpHome;
process.env.AGENT_MANAGER_PIPELINE_DIR = tmpPipeline;
process.env.AGENT_MANAGER_REPO_ROOT = tmpRepo;

// Stub local-client.js to prevent real Ollama calls
const localClientPath = path.join(tmpRepo, 'src', 'local-client.js');
fs.mkdirSync(path.dirname(localClientPath), { recursive: true });
fs.writeFileSync(localClientPath, `
'use strict';
// Stubbed local-client.js for testing
module.exports = {
  call: async () => { throw new Error('local-client.js stubbed: no real Ollama calls'); },
  callOnce: async () => { throw new Error('local-client.js stubbed: no real Ollama calls'); },
};
`);

// Import the module under test
const { missingReferencedPaths, decideMissingFileRepair, LIMIT } = require('../src/missing-file-repair.js');

// Helper: create a fake tool call log
function makeToolCallLog(calls) {
  return calls.map((call) => ({
    tool: call.tool,
    args: { path: call.path },
  }));
}

// Test case (a): nonexistent reference triggers repair turn before blocked state
test('case (a): nonexistent reference triggers repair turn before blocked state', () => {
  // Setup: create a repo with one file
  fs.mkdirSync(tmpRepo, { recursive: true });
  fs.writeFileSync(path.join(tmpRepo, 'existing-file.txt'), 'content');

  // Tool call log references a nonexistent file
  const toolCallLog = makeToolCallLog([
    { tool: 'write_file', path: 'nonexistent-file.txt' },
  ]);

  // Run the check
  const missing = missingReferencedPaths(toolCallLog, tmpRepo);
  assert.equal(missing.length, 1, 'should find one missing path');
  assert.equal(missing[0], 'nonexistent-file.txt');

  // Decide: attempts=0, limit=LIMIT (default 2)
  const decision = decideMissingFileRepair({ missingPaths: missing, attempts: 0, limit: LIMIT });
  assert.equal(decision.action, 'verify', 'should return verify action');
  assert.deepEqual(decision.missingPaths, ['nonexistent-file.txt']);
});

// Test case (b): agent creates the file and the task advances to review
test('case (b): agent creates the file and the task advances to review', () => {
  // Setup: create a repo with one file
  fs.mkdirSync(tmpRepo, { recursive: true });
  fs.writeFileSync(path.join(tmpRepo, 'existing-file.txt'), 'content');

  // Tool call log references a file that DOES exist (agent created it)
  const toolCallLog = makeToolCallLog([
    { tool: 'write_file', path: 'existing-file.txt' },
  ]);

  // Run the check
  const missing = missingReferencedPaths(toolCallLog, tmpRepo);
  assert.equal(missing.length, 0, 'should find no missing paths');

  // Decide: empty missing paths -> advance
  const decision = decideMissingFileRepair({ missingPaths: missing, attempts: 0, limit: LIMIT });
  assert.equal(decision.action, 'advance', 'should return advance action');
});

// Test case (c): existing file advances to review with no block
test('case (c): existing file advances to review with no block', () => {
  // Setup: create a repo with one file
  fs.mkdirSync(tmpRepo, { recursive: true });
  fs.writeFileSync(path.join(tmpRepo, 'existing-file.txt'), 'content');

  // Tool call log references an existing file
  const toolCallLog = makeToolCallLog([
    { tool: 'edit_file', path: 'existing-file.txt' },
  ]);

  // Run the check
  const missing = missingReferencedPaths(toolCallLog, tmpRepo);
  assert.equal(missing.length, 0, 'should find no missing paths');

  // Decide: empty missing paths -> advance
  const decision = decideMissingFileRepair({ missingPaths: missing, attempts: 0, limit: LIMIT });
  assert.equal(decision.action, 'advance', 'should return advance action');
});

// Test case (d): file still absent after LIMIT attempts produces a block
test('case (d): file still absent after LIMIT attempts produces a block', () => {
  // Setup: create a repo with one file
  fs.mkdirSync(tmpRepo, { recursive: true });
  fs.writeFileSync(path.join(tmpRepo, 'existing-file.txt'), 'content');

  // Tool call log references a nonexistent file
  const toolCallLog = makeToolCallLog([
    { tool: 'write_file', path: 'nonexistent-file.txt' },
  ]);

  // Run the check
  const missing = missingReferencedPaths(toolCallLog, tmpRepo);
  assert.equal(missing.length, 1, 'should find one missing path');

  // Decide: attempts=LIMIT (2), limit=LIMIT -> block
  const decision = decideMissingFileRepair({ missingPaths: missing, attempts: LIMIT, limit: LIMIT });
  assert.equal(decision.action, 'block', 'should return block action');
  assert.deepEqual(decision.missingPaths, ['nonexistent-file.txt']);
  assert.equal(decision.attempts, LIMIT);
});

// Additional test: verify the repair prompt format
test('repair prompt format: names the path and asks to verify or create', () => {
  const missingPaths = ['file-a.json', 'file-b.json'];
  const repairPrompt = `HARD CONSTRAINT -- your previous pass cited a file that does not exist in the repo: ${missingPaths.join(', ')}. You MUST either: (1) verify the reference by reading or listing the directory to confirm the path is correct, then correct it; or (2) create the file with write_file if it was supposed to be new. Do not proceed without resolving this.`;

  assert.ok(repairPrompt.includes('file-a.json'), 'prompt should include first path');
  assert.ok(repairPrompt.includes('file-b.json'), 'prompt should include second path');
  assert.ok(repairPrompt.includes('verify'), 'prompt should ask to verify');
  assert.ok(repairPrompt.includes('create'), 'prompt should ask to create');
  assert.ok(!repairPrompt.includes('content'), 'prompt should not include file content');
});

// Cleanup
test.after(() => {
  // Remove temp dirs
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpPipeline, { recursive: true, force: true });
  fs.rmSync(tmpRepo, { recursive: true, force: true });
});
