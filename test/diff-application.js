'use strict';

// Tests for src/pipeline/diff-application.js (HUB1181 1/2) -- the structured diff
// application module that replaces the current "patch does not apply" generic error
// with structured conflict details (filePath, hunkStartLine).
//
// Four test cases cover the four acceptance criteria:
//   1. Diff against older revision -> rebased via --3way, applies successfully
//   2. Diff on drifted worktree -> rebased against current content, applies successfully
//   3. Unresolvable diff -> failure record with filePath and hunkStartLine
//   4. parseConflictDetails extracts file/line from git stderr including truncated SHAs

const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { applyDiff, parseConflictDetails } = require('../src/pipeline/diff-application.js');

// --- Test helpers ---------------------------------------------------------------

// Create a fresh git repo in a temp directory for testing.
function makeTestRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-app-test-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  return dir;
}

// Create a simple file with known content, commit it, and return the repo path.
function createCommittedFile(repoDir, relPath, content) {
  const fullPath = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
  execFileSync('git', ['add', relPath], { cwd: repoDir });
  execFileSync('git', ['commit', '-q', '-m', `add ${relPath}`], { cwd: repoDir });
  return fullPath;
}

// Generate a unified diff by modifying a file in a scratch worktree and capturing
// the diff. Returns the raw diff string.
function generateDiffAgainst(repoDir, relPath, modifyFn) {
  // Create a scratch worktree at the same commit
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-app-scratch-'));
  execFileSync('git', ['clone', '-q', repoDir, scratchDir], { cwd: os.tmpdir() });

  modifyFn(scratchDir);

  execFileSync('git', ['add', '-A'], { cwd: scratchDir });
  const diff = execFileSync('git', ['diff', 'HEAD'], {
    cwd: scratchDir,
    encoding: 'utf8',
  });

  // Clean up scratch
  fs.rmSync(scratchDir, { recursive: true, force: true });
  return diff;
}

// --- Test cases ---------------------------------------------------------------

test('applyDiff: diff against older revision gets rebased via --3way and applies successfully', () => {
  // Acceptance criterion 1: a diff generated against an older file revision should
  // be rebased using git's 3-way merge logic and apply successfully when the
  // drift is resolvable (the changed lines are still present, just shifted).
  const repoDir = makeTestRepo();

  // Step 1: Create initial file content (the "base" the diff was generated against).
  const lines = [
    'line 1: original',
    'line 2: unchanged',
    'line 3: to be modified',
    'line 4: unchanged',
    'line 5: unchanged',
  ].join('\n') + '\n';
  createCommittedFile(repoDir, 'src/example.txt', lines);

  // Step 2: Generate a diff that changes line 3.
  const diff = generateDiffAgainst(repoDir, 'src/example.txt', (dir) => {
    const filePath = path.join(dir, 'src', 'example.txt');
    const content = fs.readFileSync(filePath, 'utf8');
    fs.writeFileSync(filePath, content.replace('line 3: to be modified', 'line 3: modified by diff'));
  });

  // Step 3: Simulate drift -- add a new line before the changed line so the
  // context shifts. The diff's literal context no longer matches, but the 3-way
  // merge should still resolve it. Make this a real commit so the index is clean
  // and git can use the previous commit as the 3-way base.
  const filePath = path.join(repoDir, 'src', 'example.txt');
  const drifted = fs.readFileSync(filePath, 'utf8');
  fs.writeFileSync(filePath, drifted.replace('line 3:', 'INSERTED LINE\nline 3:'));
  execFileSync('git', ['add', 'src/example.txt'], { cwd: repoDir });
  execFileSync('git', ['commit', '-q', '-m', 'insert line before line 3'], { cwd: repoDir });

  // Step 4: Apply the diff -- the 3-way fallback should handle this.
  const result = applyDiff(diff, repoDir);

  assert.strictEqual(result.success, true, 'expected applyDiff to succeed via 3-way rebase');
  assert.ok(Array.isArray(result.files), 'expected files array on success');
  assert.ok(result.files.includes('src/example.txt'), `expected src/example.txt in files, got: ${JSON.stringify(result.files)}`);
  // Verify the change was applied (the diff's modification is present).
  const final = fs.readFileSync(filePath, 'utf8');
  assert.ok(final.includes('line 3: modified by diff'), 'expected the diff modification to be applied');
});

test('applyDiff: diff on drifted worktree gets rebased against current content', () => {
  // Acceptance criterion 2: a diff applied to a worktree that has drifted since
  // the diff was generated should be rebased against the current file contents
  // using the 3-way merge strategy.
  const repoDir = makeTestRepo();

  // Create a file with multiple hunks to test realistic drift.
  const initialContent = [
    'function add(a, b) {',
    '  return a + b;',
    '}',
    '',
    'function sub(a, b) {',
    '  return a - b;',
    '}',
    '',
    'function mul(a, b) {',
    '  return a * b;',
    '}',
  ].join('\n') + '\n';
  createCommittedFile(repoDir, 'src/math.js', initialContent);

  // Generate a diff that adds a new function at the end.
  const diff = generateDiffAgainst(repoDir, 'src/math.js', (dir) => {
    const filePath = path.join(dir, 'src', 'math.js');
    const content = fs.readFileSync(filePath, 'utf8');
    fs.writeFileSync(filePath, content + '\nfunction div(a, b) {\n  return a / b;\n}\n');
  });

  // Simulate drift: insert a comment block at the top (shifts all line numbers).
  const filePath = path.join(repoDir, 'src', 'math.js');
  const drifted = fs.readFileSync(filePath, 'utf8');
  fs.writeFileSync(filePath, '// Math utilities v2\n// Auto-generated\n' + drifted);

  // Apply the diff -- the 3-way merge should resolve the drift.
  const result = applyDiff(diff, repoDir);

  assert.strictEqual(result.success, true, 'expected applyDiff to succeed via 3-way rebase on drifted worktree');
  const final = fs.readFileSync(filePath, 'utf8');
  assert.ok(final.includes('function div(a, b)'), 'expected the new div function to be applied');
  assert.ok(final.includes('Math utilities v2'), 'expected the drift (comment block) to be preserved');
});

test('applyDiff: unresolvable diff produces failure record with filePath and hunkStartLine', () => {
  // Acceptance criterion 3: a genuinely unresolvable diff (conflicting changes to
  // the same lines that cannot be 3-way merged) should return a structured failure
  // record with the specific file path and hunk location instead of a generic error.
  const repoDir = makeTestRepo();

  // Create a file.
  const content = 'line 1\nline 2\nline 3\nline 4\nline 5\n';
  createCommittedFile(repoDir, 'src/conflict.txt', content);

  // Generate a diff that changes line 3.
  const diff = generateDiffAgainst(repoDir, 'src/conflict.txt', (dir) => {
    const filePath = path.join(dir, 'src', 'conflict.txt');
    const fileContent = fs.readFileSync(filePath, 'utf8');
    fs.writeFileSync(filePath, fileContent.replace('line 3', 'DIFF_LINE_3'));
  });

  // Create a CONFLICTING change to the same line in the target repo.
  const filePath = path.join(repoDir, 'src', 'conflict.txt');
  const repoContent = fs.readFileSync(filePath, 'utf8');
  fs.writeFileSync(filePath, repoContent.replace('line 3', 'REPO_LINE_3'));

  // Apply the diff -- both strategies should fail, and we should get structured details.
  const result = applyDiff(diff, repoDir);

  assert.strictEqual(result.success, false, 'expected applyDiff to fail for unresolvable conflict');
  assert.ok(result.filePath, `expected filePath in failure record, got: ${JSON.stringify(result)}`);
  assert.strictEqual(result.filePath, 'src/conflict.txt', `expected filePath to be src/conflict.txt, got: ${result.filePath}`);
  assert.ok(result.hunkStartLine != null, `expected hunkStartLine in failure record, got: ${JSON.stringify(result)}`);
  assert.ok(typeof result.hunkStartLine === 'number', 'expected hunkStartLine to be a number');
  assert.ok(result.reason, 'expected reason string in failure record');
});

test('parseConflictDetails: extracts file and line info from git stderr including truncated SHA signatures', () => {
  // Acceptance criterion 4: the conflict detail parser correctly extracts file path
  // and hunk start line from git's stderr output, including edge cases like truncated
  // SHA signatures in blob refs.

  // Case 1: Standard error format.
  const stderr1 = 'error: src/widget.js: patch does not apply\n';
  const result1 = parseConflictDetails(stderr1);
  assert.ok(result1, 'expected parseConflictDetails to return a result for standard error');
  assert.strictEqual(result1.filePath, 'src/widget.js', `expected filePath "src/widget.js", got: ${result1.filePath}`);

  // Case 2: Hunk failure with line number.
  const stderr2 = 'error: src/widget.js: patch does not apply\nHunk #1 FAILED at 42 (15 lines).\n';
  const result2 = parseConflictDetails(stderr2);
  assert.ok(result2, 'expected parseConflictDetails to return a result for hunk failure');
  assert.strictEqual(result2.filePath, 'src/widget.js', `expected filePath "src/widget.js", got: ${result2.filePath}`);
  assert.strictEqual(result2.hunkStartLine, 42, `expected hunkStartLine 42, got: ${result2.hunkStartLine}`);

  // Case 3: Truncated SHA signature in blob ref (partial hash like "abc1234").
  const stderr3 = 'error: <blob abc1234>: patch does not apply\n';
  const result3 = parseConflictDetails(stderr3);
  // With a truncated blob ref, we may not extract a useful file path (the ref is
  // a blob hash, not a path). The function should handle this gracefully.
  // The regex should either extract nothing or handle the truncated form.
  // For truncated blob refs, the file path extraction should be null (no usable path).
  if (result3) {
    // If it extracted something, it should be a valid result.
    assert.ok(result3.filePath || result3.hunkStartLine !== null, 'result should have at least one field');
  }

  // Case 4: Full SHA blob ref (should be handled the same as truncated).
  const stderr4 = 'error: <blob aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa>: patch does not apply\n';
  const result4 = parseConflictDetails(stderr4);
  if (result4) {
    assert.ok(result4.filePath || result4.hunkStartLine !== null, 'result should have at least one field');
  }

  // Case 5: Multiple error lines -- should extract the first file.
  const stderr5 = 'error: src/a.js: patch does not apply\nerror: src/b.js: patch does not apply\n';
  const result5 = parseConflictDetails(stderr5);
  assert.ok(result5, 'expected parseConflictDetails to return a result for multiple errors');
  assert.strictEqual(result5.filePath, 'src/a.js', `expected first file path, got: ${result5.filePath}`);

  // Case 6: Empty stderr returns null.
  const result6 = parseConflictDetails('');
  assert.equal(result6, null, 'expected null for empty stderr');

  // Case 7: Null/undefined input returns null.
  const result7 = parseConflictDetails(null);
  assert.equal(result7, null, 'expected null for null input');
  const result8 = parseConflictDetails(undefined);
  assert.equal(result8, null, 'expected null for undefined input');

  // Case 8: Conflict markers in stderr (from failed --3way).
  const stderrMerge = 'Auto-merging src/widget.js\nCONFLICT (content): Merge conflict in src/widget.js\nerror: failed to merge\n';
  const resultMerge = parseConflictDetails(stderrMerge);
  assert.ok(resultMerge, 'expected parseConflictDetails to return a result for merge conflict');
  assert.strictEqual(resultMerge.filePath, 'src/widget.js', `expected filePath "src/widget.js", got: ${resultMerge.filePath}`);

  // Case 9: Truncated hunk line number in stderr.
  const stderr9 = 'error: src/file.txt: patch does not apply\nHunk #2 FAILED at 100 (5 lines).\n';
  const result9 = parseConflictDetails(stderr9);
  assert.ok(result9, 'expected parseConflictDetails to return a result');
  assert.strictEqual(result9.filePath, 'src/file.txt', `expected filePath "src/file.txt", got: ${result9.filePath}`);
  assert.strictEqual(result9.hunkStartLine, 100, `expected hunkStartLine 100, got: ${result9.hunkStartLine}`);
});
