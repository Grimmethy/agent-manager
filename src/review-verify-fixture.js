'use strict';

// Injected deps for driving the REAL verifyDiff with no repo, no sandbox and no git (used by review-verify-outcomes.test.js and
// review-executed-verification-real-verify.test.js). mode: 'pass' (covering test passes), 'fail-with-diff' (fails with the diff on every run,
// passes on the base), 'fail-once' (fails the first run with the diff, passes on every run after it), 'throw' (the scratch-worktree step
// throws), 'throw-mid-test' (the test run with the diff throws, after the covering tests have started).

const fs = require('node:fs');
const path = require('node:path');

const TEST_FILE = 'src/a.test.js';
const RAW_DIFF = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-x\n+y\n';

// A test name far longer than the record limit; the two tags differ only at the very end.
function longName(tag) {
  return 'parses input ' + 'x'.repeat(20000) + ' ' + tag;
}

function makeDeps(mode) {
  let applied = false;
  let diffRuns = 0;
  const calls = [];
  const cleanups = [];
  const deps = {
    resolvePy: () => 'python3',
    prepare: (repoRoot, mainBranch, worktreeDir) => {
      if (mode === 'throw') throw new Error('boom: scratch worktree exploded');
      fs.mkdirSync(path.join(worktreeDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(worktreeDir, 'src', 'a.js'), 'y\n');
      fs.writeFileSync(path.join(worktreeDir, TEST_FILE), "test('parses input', () => {});\n");
      return { ok: true };
    },
    relink: () => [],
    precheck: { check: () => ({ ok: true }) },
    applyDiff: () => { applied = true; return { applied: true }; },
    unapplyDiff: () => { applied = false; return { applied: true }; },
    cleanup: (repoRoot, worktreeDir) => { cleanups.push(worktreeDir); try { fs.rmSync(worktreeDir, { recursive: true, force: true }); } catch { /* best-effort */ } },
    findTests: () => ({ js: [TEST_FILE], py: [] }),
    run: ({ bin, args }) => {
      calls.push({ bin, args, applied });
      if (bin === 'node' && args[0] === '--check') return { ran: true, exitCode: 0, timedOut: false, output: '', fullOutput: '', missingModules: [] };
      if (mode === 'fail-long-name' && applied) {
        const out = `not ok 1 - ${longName('A')}\n`;
        return { ran: true, exitCode: 1, timedOut: false, output: out, fullOutput: out, missingModules: [] };
      }
      if (mode === 'fail-long-name-b') {
        const out = `not ok 1 - ${longName(applied ? 'B' : 'A')}\n`;
        return { ran: true, exitCode: 1, timedOut: false, output: out, fullOutput: out, missingModules: [] };
      }
      if (mode === 'throw-mid-test' && applied) throw new Error('boom: test runner died mid-step');
      if (applied && mode === 'fail-with-diff') {
        const out = 'not ok 1 - parses input\n';
        return { ran: true, exitCode: 1, timedOut: false, output: out, fullOutput: out, missingModules: [] };
      }
      if (applied && mode === 'fail-once') {
        diffRuns += 1;
        if (diffRuns === 1) {
          const out = 'not ok 1 - parses input\n';
          return { ran: true, exitCode: 1, timedOut: false, output: out, fullOutput: out, missingModules: [] };
        }
      }
      return { ran: true, exitCode: 0, timedOut: false, output: 'ok 1 - parses input\n', fullOutput: 'ok 1 - parses input\n', missingModules: [] };
    },
  };
  return { deps, calls, cleanups };
}

module.exports = { makeDeps, longName, TEST_FILE, RAW_DIFF };
