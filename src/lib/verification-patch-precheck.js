'use strict';

// Pre-test patch check for executed verification (HUB1124 2/5). Runs BEFORE the diff is applied to the scratch worktree, so tests are never spent on a
// diff that is empty or cannot apply. A dry run only: `git apply --check` reads the patch and writes nothing to the worktree.
//
// Returns { kind: 'ok' | 'patch-empty' | 'patch-apply-failed', detail }.

const { execFileSync } = require('node:child_process');

function defaultCheck(worktree, diff) {
  try {
    execFileSync('git', ['apply', '--check', '-'], { cwd: worktree, input: diff, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000 });
    return { ok: true };
  } catch (e) {
    const stderr = e && e.stderr ? String(e.stderr).trim() : '';
    return { ok: false, reason: stderr || String((e && e.message) || e) };
  }
}

function precheckPatch({ diff, worktree, deps = {} } = {}) {
  if (!String(diff || '').trim()) return { kind: 'patch-empty', detail: 'the diff is empty' };
  if (!worktree || typeof worktree !== 'string') return { kind: 'patch-apply-failed', detail: 'no scratch worktree to check the patch against' };
  const check = deps.check || defaultCheck;
  const r = check(worktree, diff);
  if (!r || !r.ok) return { kind: 'patch-apply-failed', detail: `the diff does not apply to the scratch worktree: ${(r && r.reason) || 'unknown'}` };
  return { kind: 'ok', detail: 'the diff applies cleanly' };
}

module.exports = { precheckPatch };
