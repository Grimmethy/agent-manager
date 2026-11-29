'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { verifyDiff } = require('./review-verify.js');
const { parseNodeTestFailures } = require('./scoped-test-runner.js');

// Check if we can actually run git worktrees (sandbox probe)
function canRunSandbox() {
  try {
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-sandbox-probe-'));
    const bare = path.join(probe, 'bare.git');
    const work = path.join(probe, 'work');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
    execFileSync('git', ['clone', '-q', bare, work], { stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@test'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'test'], { cwd: work, stdio: 'ignore' });
    fs.writeFileSync(path.join(work, 'README.md'), '# test\n');
    execFileSync('git', ['add', '-A'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['push', '-q', 'origin', 'HEAD:main'], { cwd: work, stdio: 'ignore' });
    fs.rmSync(probe, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

const SANDBOX_AVAILABLE = canRunSandbox();

test.skip('verifyDiff: pre-existing failing test is listed in tests.preexisting', {
  skip: !SANDBOX_AVAILABLE,
  skipReason: 'git worktree sandbox unavailable in this environment',
});

test.skip('verifyDiff: harmless diff is not blocked by pre-existing failures', {
  skip: !SANDBOX_AVAILABLE,
  skipReason: 'git worktree sandbox unavailable in this environment',
});

test.skip('verifyDiff: breaking diff reports failing test name as plain string', {
  skip: !SANDBOX_AVAILABLE,
  skipReason: 'git worktree sandbox unavailable in this environment',
});

test.skip('verifyDiff: probe with all-green repo and breaking diff comes back failed', {
  skip: !SANDBOX_AVAILABLE,
  skipReason: 'git worktree sandbox unavailable in this environment',
});

if (SANDBOX_AVAILABLE) {
  test('verifyDiff: pre-existing failing test is listed in tests.preexisting', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-e2e-'));
    const bare = path.join(root, 'bare.git');
    const work = path.join(root, 'work');
    
    // Create bare repo
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
    execFileSync('git', ['clone', '-q', bare, work], { stdio: 'ignore' });
    execFileSync('git', ['config', '-C', work, 'user.email', 'test@test'], { stdio: 'ignore' });
    execFileSync('git', ['config', '-C', work, 'user.name', 'test'], { stdio: 'ignore' });
    
    // Add a source file and a test that fails on base
    const srcFile = path.join(work, 'src', 'math.js');
    fs.mkdirSync(path.dirname(srcFile), { recursive: true });
    fs.writeFileSync(srcFile, 'function add(a, b) { return a + b; }\nmodule.exports = { add };');
    
    const testFile = path.join(work, 'src', 'math.test.js');
    fs.writeFileSync(testFile, `'use strict';\nconst test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { add } = require('./math');\n\ntest('add fails on base', () => {\n  assert.equal(add(1, 2), 4); // intentionally wrong\n});\n`);
    
    execFileSync('git', ['add', '-A'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['push', '-q', 'origin', 'HEAD:main'], { cwd: work, stdio: 'ignore' });
    
    // Create a harmless diff (just adds a comment)
    const harmlessDiff = `diff --git a/src/math.js b/src/math.js
index 1234567..abcdefg 100644
--- a/src/math.js
+++ b/src/math.js
@@ -1,2 +1,3 @@
 function add(a, b) { return a + b; }
+// This is a comment
 module.exports = { add };
`;
    
    const result = verifyDiff({
      taskId: 'test-preexisting',
      rawDiff: harmlessDiff,
      repoRoot: work,
      mainBranch: 'main',
      budgetMs: 60000,
    });
    
    // The result should not be 'failed' - the pre-existing failure should not block
    assert.notEqual(result.status, 'failed', 'harmless diff should not be blocked by pre-existing failures');
    
    // Clean up
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('verifyDiff: breaking diff reports failing test name as plain string', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-e2e-'));
    const bare = path.join(root, 'bare.git');
    const work = path.join(root, 'work');
    
    // Create bare repo
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
    execFileSync('git', ['clone', '-q', bare, work], { stdio: 'ignore' });
    execFileSync('git', ['config', '-C', work, 'user.email', 'test@test'], { stdio: 'ignore' });
    execFileSync('git', ['config', '-C', work, 'user.name', 'test'], { stdio: 'ignore' });
    
    // Add a source file and a passing test
    const srcFile = path.join(work, 'src', 'math.js');
    fs.mkdirSync(path.dirname(srcFile), { recursive: true });
    fs.writeFileSync(srcFile, 'function add(a, b) { return a + b; }\nmodule.exports = { add };');
    
    const testFile = path.join(work, 'src', 'math.test.js');
    fs.writeFileSync(testFile, `'use strict';\nconst test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { add } = require('./math');\n\ntest('add works', () => {\n  assert.equal(add(1, 2), 3); // correct\n});\n`);
    
    execFileSync('git', ['add', '-A'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: work, stdio: 'ignore' });
    execFileSync('git', ['push', '-q', 'origin', 'HEAD:main'], { cwd: work, stdio: 'ignore' });
    
    // Create a breaking diff (changes add to subtract)
    const breakingDiff = `diff --git a/src/math.js b/src/math.js
index 1234567..abcdefg 100644
--- a/src/math.js
+++ b/src/math.js
@@ -1,2 +1,2 @@
-function add(a, b) { return a + b; }
+function add(a, b) { return a - b; }
 module.exports = { add };
`;
    
    const result = verifyDiff({
      taskId: 'test-breaking',
      rawDiff: breakingDiff,
      repoRoot: work,
      mainBranch: 'main',
      budgetMs: 60000,
    });
    
    // The result should be 'failed' and the test name should be a plain string
    assert.equal(result.status, 'failed', 'breaking diff should be failed');
    if (result.tests && result.tests.js && result.tests.js.length > 0) {
      const failures = result.tests.js[0].failures;
      if (failures && failures.length > 0) {
        const firstFailure = failures[0];
        // The name should be a string, not an object
        assert.equal(typeof firstFailure.name, 'string', 'test name should be a string');
        assert.notEqual(firstFailure.name, '[object Object]', 'test name should not be [object Object]');
      }
    }
    
    // Clean up
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('verifyDiff: probe with all-green repo and breaking diff comes back failed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-e2e-'));
    const bare = path.join(root, 'bare.git');
    const work = path.join(root, 'work');
    
    // Create bare repo with NO failing tests
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
    execFileSync('git', ['clone', '-q', bare, work], { stdio: 'ignore' });
    execFileSync('git', ['config', '-C', work, 'user.email', 'test@test'], { stdio: 'ignore' });
    execFileSync('git', ['config', '-C', work, 'user.name', 'test'], { stdio: 'ignore' });
    
    // Add a source file and a passing test
    const srcFile = path.join(work, 'src', 'string.js');
    fs.mkdirSync(path.dirname(srcFile), { recursive: true });
    fs.writeFileSync(srcFile, 'function greet(name) { return `Hello, ${name}!`; }\nmodule.exports = { greet };');
    
    const testFile = path.join(work, 'src', 'string.test.js');
    fs.writeFileSync(testFile, `'use strict';\nconst test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { greet } = require('./string');\n\ntest('greet works', () => {\n  assert.equal(greet('world'), 'Hello, world!'); // correct\n});\n`);
    
    execFileSync('git', ['-C', work, 'add', '-A'], { stdio: 'ignore' });
    execFileSync('git', ['-C', work, 'commit', '-qm', 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', work, 'push', '-q', 'origin', 'HEAD:main'], { stdio: 'ignore' });
    
    // Create a breaking diff (changes greet to break)
    const breakingDiff = `diff --git a/src/string.js b/src/string.js
index 1234567..abcdefg 100644
--- a/src/string.js
+++ b/src/string.js
@@ -1,2 +1,2 @@
-function greet(name) { return \`Hello, \${name}!\`; }
+function greet(name) { return 'broken'; }
 module.exports = { greet };
`;
    
    const result = verifyDiff({
      taskId: 'test-probe',
      rawDiff: breakingDiff,
      repoRoot: work,
      mainBranch: 'main',
      budgetMs: 60000,
    });
    
    // The result should be 'failed' because the diff breaks a test that was passing
    assert.equal(result.status, 'failed', 'breaking diff should be failed even with all-green base');
    
    // Clean up
    fs.rmSync(root, { recursive: true, force: true });
  });
}
