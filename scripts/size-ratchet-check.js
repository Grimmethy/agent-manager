#!/usr/bin/env node
'use strict';

// Fast size-ratchet check for a merge gate: scans only the source files a branch changed and compares them with the frozen allowlist.
//   node scripts/size-ratchet-check.js --base <git ref>   exit 0 (clean, or offenders listed), 2 usage / git failure
// It NEVER fails a branch for size (owner decision 2026-11-28, feature 'over the size cap never blocks a change: it files a refactor task for the offending file'): a file or
// function over its cap is LISTED, one per line on stdout after a count line, and the exit code stays 0. Before this the check exited 1, and the verifier refused every branch that
// touched a file that was already over its cap, whatever the branch did to it (2026-11-29: a five-line fix to a file 57 lines over its cap was sent back as needs-work). The
// refactor task for each listed file is filed by a separate step of the same feature. --strict restores exit 1 for a person who wants the old gate by hand.
// Offenders are per file (a file's length and each function's length depend on that file alone), so scanning just the changed files finds exactly what the
// full scan in src/size-ratchet.test.js would find in them, in seconds instead of minutes. It never writes the allowlist.
// Test hooks (shared with size-ratchet-regen.js): AGENT_MANAGER_SIZE_RATCHET_ROOT, AGENT_MANAGER_SIZE_RATCHET_ALLOWLIST.

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { scanOffenders, allowlistPath, repoRoot } = require('./size-ratchet-regen.js');

// -> readable violations: offenders that are not on the allowlist, and listed offenders above their cap.
function checkRatchet(current, allowlist) {
  const problems = [];
  for (const kind of ['files', 'functions']) {
    const label = kind === 'files' ? 'file' : 'function';
    for (const [key, lines] of Object.entries(current[kind])) {
      const cap = (allowlist[kind] || {})[key];
      if (cap === undefined) problems.push(`${label} ${key} has ${lines} lines and is not on the allowlist`);
      else if (lines > cap) problems.push(`${label} ${key} grew to ${lines} lines (cap ${cap})`);
    }
  }
  return problems;
}

// -> { files: [repo-relative paths added/copied/modified/renamed since the merge-base of <base> and HEAD, in the working tree] } or { error }.
// Comparing the WORKING TREE with the merge-base covers both shapes a gate sees: a checked-out branch (its commits) and a trial merge made with
// `git merge --no-commit` (staged, not yet committed, so `<base>...HEAD` would show nothing).
function git(root, args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (r.error || r.status !== 0) return { error: `git ${args.join(' ')} failed: ${(r.error && r.error.message) || String(r.stderr || '').trim() || `exit ${r.status}`}` };
  return { out: String(r.stdout) };
}
function changedFiles(root, base) {
  const mb = git(root, ['merge-base', base, 'HEAD']);
  if (mb.error) return mb;
  const d = git(root, ['diff', '--name-only', '--diff-filter=ACMR', mb.out.trim()]);
  if (d.error) return d;
  // Untracked files are new files the branch has not staged yet; `git diff` against the merge-base does not list them.
  const u = git(root, ['ls-files', '--others', '--exclude-standard']);
  if (u.error) return u;
  const files = [...new Set([...d.out.split('\n'), ...u.out.split('\n')].filter(Boolean))];
  return { files };
}

function main(argv) {
  const i = argv.indexOf('--base');
  const base = i >= 0 ? argv[i + 1] : undefined;
  if (!base || base.startsWith('--')) { console.error('usage: node scripts/size-ratchet-check.js --base <git ref>'); return 2; }
  const root = repoRoot();
  const changed = changedFiles(root, base);
  if (changed.error) { console.error(changed.error); return 2; }
  let allowlist;
  try { allowlist = JSON.parse(fs.readFileSync(allowlistPath(), 'utf8')); } catch (e) { console.error(`cannot read the allowlist: ${e.message}`); return 2; }
  const problems = checkRatchet(scanOffenders(root, undefined, changed.files), allowlist);
  console.log(`size ratchet: scanned ${changed.files.length} changed file(s) against ${base}`);
  if (problems.length) {
    console.log(`size ratchet: ${problems.length} over the cap (listed, not blocking; a refactor task is due for each file)`);
    console.log(problems.join('\n'));
    if (argv.includes('--strict')) return 1;
  }
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { checkRatchet, changedFiles };
