'use strict';

// Read-only check of a BLOCKED draft against every test that uses the files it changes (2026-12-23).
// Why: a draft whose own tests pass can still break a second test file that imports the same module, and the
// reviewer's text cannot tell the two apart. This runs the covering tests on the draft, then re-runs the failing
// files on the clean base, and reports which failures are the draft's own.
//
// Reads only: no queue record, branch or verdict is changed. The scratch worktree is removed at the end, on errors too.
// Nothing calls this yet; wiring into the dev manager's evidence step is a later step.
//
// Draft code runs ONLY inside the bwrap sandbox (review-verify.js runSandboxed). If the sandbox is unavailable, every
// file comes back unfinished rather than running unsandboxed.
//
// Result: { applies, ran, newFailures, alsoFailOnBase, unfinished }
//   applies         -- the draft diff applied to the current base.
//   ran             -- test files that finished a run on the draft.
//   newFailures     -- test files that fail on the draft and pass on base (the draft broke them).
//   alsoFailOnBase  -- test files that fail on the draft AND on base (not the draft's fault).
//   unfinished      -- test files that did not finish (timeout, crash, or not runnable here). Never counted as passed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { prepareAdhocWorktree, applyPartialDiff, cleanupAdhocWorktree, runGit } = require('./agentic-draft-common.js');
const { findAffectedTestFiles } = require('./scoped-test-runner.js');
const { runSandboxed } = require('./review-verify.js');

const DEFAULT_TIMEOUT_MS = 120000;

function changedFilesOf(diff) {
  const files = [];
  const re = /^diff --git a\/(\S+) b\/(\S+)/gm;
  let m;
  while ((m = re.exec(String(diff || '')))) if (!files.includes(m[2])) files.push(m[2]);
  return files;
}

// Default runner: one node test file, inside the bwrap sandbox. Any failure to run cleanly is 'not finished'.
function sandboxedRunTest(repoRoot) {
  return (cwd, file, timeoutMs) => {
    const r = runSandboxed({ worktreeDir: cwd, bin: 'node', args: ['--test', file], timeoutMs, mainRepoRoot: repoRoot });
    if (!r.ran || r.timedOut || typeof r.exitCode !== 'number') return { finished: false };
    return { finished: true, passed: r.exitCode === 0 };
  };
}

function checkBlockedDraft({ repoRoot, mainBranch, draftDiff, worktreeDir, branchName, runTest: runTestOpt, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const runTest = runTestOpt || sandboxedRunTest(repoRoot);
  const out = { applies: false, ran: [], newFailures: [], alsoFailOnBase: [], unfinished: [] };
  try {
    const prep = prepareAdhocWorktree(repoRoot, mainBranch, worktreeDir, branchName, []);
    if (prep && prep.ok === false) throw new Error(prep.message || prep.reason || 'worktree setup failed');

    const applied = applyPartialDiff(worktreeDir, draftDiff);
    if (!applied.applied) return out;
    out.applies = true;

    const affected = findAffectedTestFiles(worktreeDir, changedFilesOf(draftDiff)) || {};
    // Python covering tests are not executed by this check yet: report them as not run.
    out.unfinished.push(...(affected.py || []));

    const jsFiles = affected.js || [];
    const draftPassed = new Map();
    for (const f of jsFiles) {
      const r = runTest(worktreeDir, f, timeoutMs);
      if (!r.finished) { out.unfinished.push(f); continue; }
      out.ran.push(f);
      draftPassed.set(f, r.passed);
    }

    const failing = jsFiles.filter((f) => draftPassed.get(f) === false);
    if (!failing.length) return out;

    // Re-run the failing files on the clean base: take the draft diff back out of the worktree, then run them.
    const patch = path.join(os.tmpdir(), `blocked-draft-check-${process.pid}-${Date.now()}.patch`);
    try {
      fs.writeFileSync(patch, String(draftDiff).endsWith('\n') ? draftDiff : `${draftDiff}\n`);
      runGit(['apply', '-R', '--binary', '--whitespace=nowarn', patch], worktreeDir);
    } catch {
      // Cannot get back to base: none of these failures can be attributed, so none is counted as the draft's fault.
      out.unfinished.push(...failing);
      return out;
    } finally {
      try { fs.rmSync(patch, { force: true }); } catch { /* best-effort */ }
    }

    for (const f of failing) {
      const r = runTest(worktreeDir, f, timeoutMs);
      if (!r.finished) out.unfinished.push(f);
      else if (r.passed === false) out.alsoFailOnBase.push(f);
      else out.newFailures.push(f);
    }
    return out;
  } finally {
    try { cleanupAdhocWorktree(repoRoot, worktreeDir, branchName); } catch { /* best-effort */ }
    try { fs.rmSync(worktreeDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

module.exports = { checkBlockedDraft };
