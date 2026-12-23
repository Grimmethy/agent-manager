'use strict';

// Pure reference check for a task. It reads the repo paths and branch names that the task's blockedReason
// names in backticks, and answers for the project's checkout whether each one exists.
// Returns only {ok:true}, {ok:false, kind:'missing', missing, reason} or {ok:false, kind:'git-error', reason}.
// Only 'missing' may set needs-clarification. A git-error is unverified, not absent, so it is never reported as missing.
// Reads local files and local refs only. Nothing is sent over the network and nothing is written.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const EXT_RE = /\.[A-Za-z0-9]+$/;
const GIT_TIMEOUT_MS = 30000;

// Splits the backtick spans of a text into repo paths (a folder and an extension), escapes (a '..' segment), and branch names (a folder, no extension, no space).
// A span starting with / or ~ points outside the checkout and is skipped. A bare word or a dotted name with no folder is not a reference.
function refsOf(text) {
  const paths = [];
  const branches = [];
  const escapes = [];
  const spans = new Set();
  for (const m of String(text || '').matchAll(/`([^`\n]+)`/g)) spans.add(m[1].trim());
  for (const v of spans) {
    if (!v || v.startsWith('/') || v.startsWith('~')) continue;
    if (v.includes('..')) { escapes.push(v); continue; }
    if (v.includes('/') && EXT_RE.test(v)) paths.push(v);
    else if (v.includes('/') && !/\s/.test(v)) branches.push(v);
  }
  return { paths, branches, escapes };
}

// rev-parse of one local branch. Exit 0 is found, exit 1 is missing, anything else or a spawn failure is a git-error.
function branchState(root, branch) {
  const r = spawnSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', 'refs/heads/' + branch], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS });
  if (r.error) return { state: 'git-error', detail: r.error.message };
  if (r.status === 0) return { state: 'found' };
  if (r.status === 1) return { state: 'missing' };
  return { state: 'git-error', detail: 'git exited ' + r.status };
}

function checkTaskReferences(task, project) {
  const root = project && typeof project.checkoutRoot === 'string' ? project.checkoutRoot.trim() : '';
  if (!root) return { ok: false, kind: 'missing', missing: ['checkout'], reason: 'project checkout not configured' };
  const gen = task ? task.generatedForRepoRoot : undefined;
  if (typeof gen !== 'string' || path.resolve(gen) !== path.resolve(root)) {
    return { ok: false, kind: 'missing', missing: ['repo-root'], reason: 'task was generated for ' + (gen || '(no repo root recorded)') + ', not for checkout ' + root };
  }
  const { paths, branches, escapes } = refsOf(task ? task.blockedReason : '');
  if (!paths.length && !branches.length && !escapes.length) return { ok: true };
  const missing = [...escapes];
  for (const p of paths) if (!fs.existsSync(path.join(root, p))) missing.push(p);
  const errors = [];
  for (const b of branches) {
    const s = branchState(root, b);
    if (s.state === 'git-error') errors.push(b + ': ' + s.detail);
    else if (s.state === 'missing') missing.push(b);
  }
  if (errors.length) return { ok: false, kind: 'git-error', reason: 'could not verify references in ' + root + ': ' + errors.join('; ') };
  if (missing.length) return { ok: false, kind: 'missing', missing, reason: 'not found in ' + root + ': ' + missing.join(', ') };
  return { ok: true };
}

module.exports = { checkTaskReferences };
