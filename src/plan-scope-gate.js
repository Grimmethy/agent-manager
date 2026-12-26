// Plan-scope gate: flags plan or criteria lines that hand the task's own work to a person,
// or that name a place outside the repo.
// The outside-repo check is a heuristic: it reads the wording of each line for absolute paths,
// ~/ paths and git remote addresses. It does not see relative escapes or symlinks.
// Nothing calls planScopeLines yet; the next piece of the chain wires it into plan review.
'use strict';

const path = require('node:path');
const { DEFERRED_WORK_RES, describesProgramBehaviour } = require('./review-deterministic-gates.js');

const MAX_LEN = 200;

// git@host:owner/repo, ssh://, git://, or an http(s) URL ending in .git
const REMOTE_RES = [
  /^[\w.-]+@[\w.-]+:\S/,
  /^ssh:\/\/\S/i,
  /^git:\/\/\S/i,
  /^https?:\/\/\S+\.git\/?$/i,
];

function isDeferred(line) {
  return DEFERRED_WORK_RES.some((re) => re.test(line)) && !describesProgramBehaviour(line);
}

// Heuristic: true when a token of the line names a ~/ path, a git remote address,
// or an absolute path that resolves outside repoRoot.
function namesOutsideRepo(line, repoRoot) {
  const root = path.resolve(repoRoot);
  for (const raw of line.split(/\s+/)) {
    const token = raw.replace(/^[`'"(\[<]+/, '').replace(/[`'",;:)\]>]+$/, '');
    if (!token) continue;
    if (token.startsWith('~/')) return true;
    if (REMOTE_RES.some((re) => re.test(token))) return true;
    if (token.length > 1 && token.startsWith('/') && !token.includes('://')) {
      const rel = path.relative(root, path.resolve(token));
      if (rel === '') continue;
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return true;
    }
  }
  return false;
}

// Returns short strings "criterion: <line>" or "plan: <line>", each at most 200 characters.
// Returns [] for bad input, or when AGENT_MANAGER_PLAN_SCOPE_GATE is 'off' (read at call time).
function planScopeLines(opts) {
  if (String(process.env.AGENT_MANAGER_PLAN_SCOPE_GATE || '').trim().toLowerCase() === 'off') return [];
  const o = opts || {};
  const { criteria, planText, repoRoot } = o;
  if (!Array.isArray(criteria) || typeof planText !== 'string' || typeof repoRoot !== 'string') return [];

  const out = [];
  const seen = new Set();
  const check = (prefix, line) => {
    if (!isDeferred(line) && !namesOutsideRepo(line, repoRoot)) return;
    const s = `${prefix}${line}`.slice(0, MAX_LEN);
    if (seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  for (const c of criteria) {
    if (typeof c === 'string') check('criterion: ', c);
  }
  for (const l of planText.split(/\r?\n/)) check('plan: ', l);
  return out;
}

module.exports = { planScopeLines };
