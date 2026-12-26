'use strict';

// Missing-target resolver (contract: resolveMissingTarget). Pure: no I/O, no model call,
// no timers, no network. Given a plan path that does not exist, decide one of:
//
//   - {action:'create'}          the plan explicitly marks the path as a create target
//   - {action:'correct', to}     exactly one existing repo file is the obvious match
//   - {action:'block', reason}   no match, or more than one match (a human decides)
//
// Rule (a) is checked first. Rule (b) counts candidates in repoFiles that share the
// basename, equal the path case-insensitively, or have the same segment count with
// exactly one differing segment. Candidates are deduplicated.

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Rule (a): "mark <path> as create" or the backticked label "create `<path>`".
function isExplicitCreate(targetPath, planText) {
  if (!planText) return false;
  const p = escapeRegex(targetPath);
  const markAsCreate = new RegExp('\\bmark\\s+[`\'"*_]*' + p + '[`\'"*_]*\\s+as\\s+create\\b', 'i');
  const backticked = new RegExp('\\bcreate\\s+`' + p + '`', 'i');
  return markAsCreate.test(planText) || backticked.test(planText);
}

function basenameOf(p) {
  const parts = p.split('/');
  return parts[parts.length - 1];
}

// Rule (b): one candidate test for a single repoFiles entry.
function isCandidate(targetPath, entry) {
  if (basenameOf(entry) === basenameOf(targetPath)) return true;
  if (entry.toLowerCase() === targetPath.toLowerCase()) return true;
  const t = targetPath.split('/');
  const e = entry.split('/');
  if (t.length !== e.length) return false;
  let diff = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] !== e[i]) diff++;
  }
  return diff === 1;
}

function resolveMissingTarget(targetPath, { repoFiles, planText } = {}) {
  if (!Array.isArray(repoFiles)) {
    throw new TypeError('resolveMissingTarget: repoFiles must be an array');
  }
  if (isExplicitCreate(targetPath, planText)) {
    return { action: 'create' };
  }
  const matches = [...new Set(repoFiles.filter((entry) => isCandidate(targetPath, entry)))];
  if (matches.length === 1) {
    return { action: 'correct', to: matches[0] };
  }
  if (matches.length === 0) {
    return { action: 'block', reason: `${targetPath}: no existing file matches` };
  }
  return {
    action: 'block',
    reason: `${targetPath}: ambiguous: ${matches.join(', ')}`,
  };
}

module.exports = { resolveMissingTarget };
