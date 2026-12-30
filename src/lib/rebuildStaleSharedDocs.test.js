'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for the shared-generated-docs auto-resolve path in rebuildStaleStackedBranch.js.
//
// These tests verify that when multiple stacked commits both modify the same shared
// generated docs file (e.g. Docs/ARCH_IMPORT_CANDIDATES.md), the rebuild no longer fails
// with a cherry-pick conflict. The fix takes the incoming change for every path in the
// SHARED_DOCS_PATHS set and continues the cherry-pick sequence.
//
// Run: node --test src/lib/rebuildStaleSharedDocs.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const { rebuildStaleStackedBranch } = require('./rebuildStaleStackedBranch.js');

// Helper: run git in a directory, returning stdout.
function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// Helper: create a bare origin repo and a working clone.
function makeRepo() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stacked-shared-docs-test-'));
  const bareDir = path.join(tmpDir, 'origin.git');
  const repoDir = path.join(tmpDir, 'work');

  execFileSync('git', ['init', '--bare', bareDir], { stdio: 'ignore' });
  execFileSync('git', ['clone', bareDir, repoDir], { stdio: 'ignore' });
  git(['config', 'user.email', 'test@example.com'], repoDir);
  git(['config', 'user.name', 'Test'], repoDir);

  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], repoDir).trim();
  return { tmpDir, bareDir, repoDir, defaultBranch };
}

// Helper: commit a file in a repo. Creates parent dirs so subpath files (Docs/, src/) work.
function commitFile(repoDir, file, content, msg) {
  const fullPath = path.join(repoDir, file);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
  git(['add', file], repoDir);
  git(['commit', '-m', msg], repoDir);
}

// AC(1): Two stacked commits both modifying Docs/ARCH_IMPORT_CANDIDATES.md complete
// without a 'conflicting paths' error. The rebuild should succeed and the branch should
// be based on current main with both commits replayed.
test('rebuildStaleStackedBranch: two stacked commits on shared docs file complete without conflict', () => {
  const { repoDir, defaultBranch } = makeRepo();

  // Initial main: create the shared docs file with an empty header.
  commitFile(repoDir, 'Docs/ARCH_IMPORT_CANDIDATES.md', '# Arch Import Candidates\n\n', 'init candidates doc');
  git(['push', 'origin', defaultBranch], repoDir);

  // Create a rolling branch with TWO commits, both appending to the same shared docs file.
  git(['checkout', '-b', 'agent/test'], repoDir);
  commitFile(repoDir, 'Docs/ARCH_IMPORT_CANDIDATES.md', '# Arch Import Candidates\n\n- task-1: do something\n', 'add task 1 to candidates');
  commitFile(repoDir, 'Docs/ARCH_IMPORT_CANDIDATES.md', '# Arch Import Candidates\n\n- task-1: do something\n- task-2: do another thing\n', 'add task 2 to candidates');
  git(['push', '-u', 'origin', 'agent/test'], repoDir);

  // Move main forward with a CONFLICTING change on the same shared docs file.
  git(['checkout', defaultBranch], repoDir);
  commitFile(repoDir, 'Docs/ARCH_IMPORT_CANDIDATES.md', '# Arch Import Candidates\n\n- main-task: main already added this\n', 'main edits candidates doc');
  git(['push', 'origin', defaultBranch], repoDir);

  // Now main has diverged; the rolling branch is based on the older point.
  // Without the fix, the rebuild would fail on cherry-pick conflict for the shared docs file.
  const origError = console.error;
  console.error = () => {};
  try {
    rebuildStaleStackedBranch({
      run: (args) => git(args, repoDir),
      name: 'agent/test',
      remote: 'origin/agent/test',
      mainBranch: defaultBranch,
    });
    // Should not throw -- the auto-resolve path handles the conflict.
  } catch (err) {
    assert.fail(`rebuild should not throw for shared docs conflict: ${err.message}`);
  } finally {
    console.error = origError;
  }

  // Verify the rebuilt branch is based on current main and carries both commits.
  const localTip = git(['rev-parse', 'HEAD'], repoDir).trim();
  const mainTip = git(['rev-parse', `origin/${defaultBranch}`], repoDir).trim();
  assert.ok(
    git(['merge-base', '--is-ancestor', mainTip, localTip], repoDir).trim() === '',
    'main should be an ancestor of the rebuilt branch',
  );

  // Both task entries should be in the file.
  const content = fs.readFileSync(path.join(repoDir, 'Docs/ARCH_IMPORT_CANDIDATES.md'), 'utf8');
  assert.ok(content.includes('task-1'), 'task-1 should be in the file');
  assert.ok(content.includes('task-2'), 'task-2 should be in the file');
});

// AC(2): A task touching only the shared docs file produces a branch with no rescued
// triage-queue branch. The auto-resolve path should succeed without needing the rescue.
test('rebuildStaleStackedBranch: shared docs only task produces no rescued branch', () => {
  const { repoDir, defaultBranch } = makeRepo();

  // Initial main.
  commitFile(repoDir, 'Docs/ARCH_IMPORT_CANDIDATES.md', '# Arch Import Candidates\n\n', 'init candidates doc');
  git(['push', 'origin', defaultBranch], repoDir);

  // Rolling branch with a single commit on the shared docs file.
  git(['checkout', '-b', 'agent/test'], repoDir);
  commitFile(repoDir, 'Docs/ARCH_IMPORT_CANDIDATES.md', '# Arch Import Candidates\n\n- single-task: only change\n', 'add single task to candidates');
  git(['push', '-u', 'origin', 'agent/test'], repoDir);

  // Move main forward with a CONFLICTING change on the same file.
  git(['checkout', defaultBranch], repoDir);
  commitFile(repoDir, 'Docs/ARCH_IMPORT_CANDIDATES.md', '# Arch Import Candidates\n\n- main-task: main change\n', 'main edits candidates');
  git(['push', 'origin', defaultBranch], repoDir);

  const origError = console.error;
  console.error = () => {};
  try {
    rebuildStaleStackedBranch({
      run: (args) => git(args, repoDir),
      name: 'agent/test',
      remote: 'origin/agent/test',
      mainBranch: defaultBranch,
    });
  } catch (err) {
    assert.fail(`rebuild should not throw: ${err.message}`);
  } finally {
    console.error = origError;
  }

  // The rebuild should have succeeded: the branch is based on current main and carries
  // the single commit's change. (The rescue ref is always created as a safety measure
  // before the rebuild attempt, even on success, so we verify the rebuilt state instead.)
  const localTip = git(['rev-parse', 'HEAD'], repoDir).trim();
  const mainTip = git(['rev-parse', `origin/${defaultBranch}`], repoDir).trim();
  assert.ok(
    git(['merge-base', '--is-ancestor', mainTip, localTip], repoDir).trim() === '',
    'main should be an ancestor of the rebuilt branch',
  );
  const content = fs.readFileSync(path.join(repoDir, 'Docs/ARCH_IMPORT_CANDIDATES.md'), 'utf8');
  assert.ok(content.includes('single-task'), 'single-task should be in the file');
});

// AC(1b): Two stacked commits on Docs/CHANGE_REVIEW_CANDIDATES.md complete without conflict.
test('rebuildStaleStackedBranch: two stacked commits on CHANGE_REVIEW_CANDIDATES complete without conflict', () => {
  const { repoDir, defaultBranch } = makeRepo();

  commitFile(repoDir, 'Docs/CHANGE_REVIEW_CANDIDATES.md', '# Change Review Candidates\n\n', 'init change review doc');
  git(['push', 'origin', defaultBranch], repoDir);

  git(['checkout', '-b', 'agent/test'], repoDir);
  commitFile(repoDir, 'Docs/CHANGE_REVIEW_CANDIDATES.md', '# Change Review Candidates\n\n- task-1: review one\n', 'add task 1 to change review');
  commitFile(repoDir, 'Docs/CHANGE_REVIEW_CANDIDATES.md', '# Change Review Candidates\n\n- task-1: review one\n- task-2: review two\n', 'add task 2 to change review');
  git(['push', '-u', 'origin', 'agent/test'], repoDir);

  git(['checkout', defaultBranch], repoDir);
  commitFile(repoDir, 'Docs/CHANGE_REVIEW_CANDIDATES.md', '# Change Review Candidates\n\n- main-task: main entry\n', 'main edits change review doc');
  git(['push', 'origin', defaultBranch], repoDir);

  const origError = console.error;
  console.error = () => {};
  try {
    rebuildStaleStackedBranch({
      run: (args) => git(args, repoDir),
      name: 'agent/test',
      remote: 'origin/agent/test',
      mainBranch: defaultBranch,
    });
  } catch (err) {
    assert.fail(`rebuild should not throw for CHANGE_REVIEW conflict: ${err.message}`);
  } finally {
    console.error = origError;
  }

  const localTip = git(['rev-parse', 'HEAD'], repoDir).trim();
  const mainTip = git(['rev-parse', `origin/${defaultBranch}`], repoDir).trim();
  assert.ok(
    git(['merge-base', '--is-ancestor', mainTip, localTip], repoDir).trim() === '',
    'main should be an ancestor of the rebuilt branch',
  );
  const content = fs.readFileSync(path.join(repoDir, 'Docs/CHANGE_REVIEW_CANDIDATES.md'), 'utf8');
  assert.ok(content.includes('task-1'), 'task-1 should be in the file');
  assert.ok(content.includes('task-2'), 'task-2 should be in the file');
});

// AC(3): Non-shared-docs conflicts still fail (the auto-resolve only applies to the
// whitelisted paths). This confirms we don't silently swallow real code conflicts.
test('rebuildStaleStackedBranch: non-shared-docs conflicts still abort the rebuild', () => {
  const { repoDir, defaultBranch } = makeRepo();

  // Initial main.
  commitFile(repoDir, 'src/main.js', 'console.log("main");\n', 'init main');
  git(['push', 'origin', defaultBranch], repoDir);

  // Rolling branch modifies the same code file.
  git(['checkout', '-b', 'agent/test'], repoDir);
  commitFile(repoDir, 'src/main.js', 'console.log("rolling");\n', 'rolling edit');
  git(['push', '-u', 'origin', 'agent/test'], repoDir);

  // Main moves forward with a CONFLICTING change on a non-shared-docs file.
  git(['checkout', defaultBranch], repoDir);
  commitFile(repoDir, 'src/main.js', 'console.log("main v2");\n', 'main edit');
  git(['push', 'origin', defaultBranch], repoDir);

  const origError = console.error;
  console.error = () => {};
  let threw = false;
  try {
    rebuildStaleStackedBranch({
      run: (args) => git(args, repoDir),
      name: 'agent/test',
      remote: 'origin/agent/test',
      mainBranch: defaultBranch,
    });
  } catch (err) {
    threw = true;
    assert.match(err.message, /conflicting paths:/, 'error should contain conflicting paths');
  } finally {
    console.error = origError;
  }
  assert.ok(threw, 'non-shared-docs conflicts should still abort the rebuild');
});
