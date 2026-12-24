// Regression: the base test run's failure names must be read from the FULL output, not the 4000-character tail.
// A failure that sits earlier than the tail is still a PRE-EXISTING failure, so it must not be blamed on the draft.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifyDiff } = require('./review-verify.js');

const TASK_ID = 'endings-test';
const RAW_DIFF = [
  'diff --git a/src/foo.js b/src/foo.js',
  '--- a/src/foo.js',
  '+++ b/src/foo.js',
  '@@ -1 +1 @@',
  '-const a = 1;',
  '+const a = 2;',
  '',
].join('\n');

// Output that names the same two failing tests on both runs, with more than 4000 characters between them.
const FILLER = `# filler line that names no test\n${'x'.repeat(120)}\n`.repeat(60);
function failingOutput() {
  return `not ok 1 - alpha check\n${FILLER}not ok 2 - beta check\n`;
}

// Mirrors runSandboxed: `output` is the last 4000 characters, `fullOutput` is everything.
function runResult(fullOutput, exitCode) {
  return { ran: true, exitCode, timedOut: false, output: fullOutput.slice(-4000), fullOutput, missingModules: [] };
}

test('a base failure earlier than the 4000-char tail is not blamed on the draft', () => {
  const worktreeDir = path.join(os.tmpdir(), `agent-manager-review-worktree-${TASK_ID}`);
  fs.mkdirSync(path.join(worktreeDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(worktreeDir, 'src', 'foo.test.js'), '// covering test fixture\n');
  fs.writeFileSync(path.join(worktreeDir, 'src', 'foo.js'), 'const a = 1;\n');
  const { execFileSync } = require('node:child_process');
  const git = (...a) => execFileSync('git', a, { cwd: worktreeDir, stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'base');
  try {
    const fullBase = failingOutput();
    assert.ok(fullBase.length - fullBase.lastIndexOf('not ok 1 - alpha check') > 4000, 'fixture must put alpha outside the tail');
    let testRuns = 0;
    const deps = {
      prepare: () => ({ ok: true }),
      relink: () => [],
      resolvePy: () => null,
      precheck: {},
      applyDiff: () => ({ applied: true }),
      unapplyDiff: () => ({ applied: true }),
      cleanup: () => {},
      findTests: () => ({ js: ['src/foo.test.js'], py: [] }),
      provision: () => ({ copied: true }),
      run: ({ args }) => {
        if (args.includes('--check')) return runResult('', 0);
        testRuns += 1;
        // First --test run is the draft (with the diff), second is the base (diff reversed).
        return testRuns === 1 ? runResult(failingOutput(), 1) : runResult(fullBase, 1);
      },
    };
    const result = verifyDiff({
      taskId: TASK_ID, rawDiff: RAW_DIFF, repoRoot: os.tmpdir(), mainBranch: 'main', pythonBin: null, deps,
    });
    assert.ok(result.tests, `no test stage ran: ${(result.reasons || []).join(' | ')}`);
    assert.notEqual(result.status, 'failed', `status was ${result.status}: ${(result.reasons || []).join(' | ')}`);
    assert.deepEqual(result.tests.failures, [], 'no pre-existing failure may be listed as caused by the draft');
    assert.ok(result.tests.preexisting.includes('alpha check'), 'alpha is pre-existing on the base');
    assert.ok(result.tests.preexisting.includes('beta check'), 'beta is pre-existing on the base');
    assert.equal(testRuns, 2, 'draft run and base run both happened');
  } finally {
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
});
