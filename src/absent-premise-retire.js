'use strict';

// absentPremiseRetireVerdict: pure helper that decides whether a task's invalid-premise
// staleness flag may be acted on as a retire. No I/O: the caller injects existsInRepo and
// trackedBasenames. Not wired into the sweep in this piece.
//
// Contract, read from src/adhoc-staleness-flag.js:
//   - the flag is task.stalenessFlag with fields reason, disposition, confidence and
//     confidenceSource (writeFlag, about line 143). The spec's "verdict" is the real
//     field disposition.
//   - body text is task.promptContext.rawText, falling back to task.title (the sweep's taskText).
//   - deps.existsInRepo(path) returns a boolean; deps.trackedBasenames is an array of strings.
//
// Deviations from the spec: flag-not-eligible and premise-present are decline reasons added
// beyond the four the spec lists.
// Design choices: a create target is a backtick path directly after create, add, new file or
// new module. A named path is any backtick token containing '/' or a file extension.

const CREATE_TARGET_RE = /\b(?:create|add|new file|new module)\s+`([^`\n]+)`/gi;
const BACKTICK_RE = /`([^`\n]+)`/g;

function looksLikePath(token) {
  return token.includes('/') || /\.[A-Za-z0-9]+$/.test(token);
}

function bodyText(task) {
  const pc = task.promptContext;
  if (pc && typeof pc.rawText === 'string' && pc.rawText) return pc.rawText;
  if (typeof task.title === 'string') return task.title;
  return '';
}

function absentPremiseRetireVerdict(task, deps) {
  const decline = (reason, checkedPaths = []) => ({ retire: false, reason, checkedPaths });

  if (!deps || typeof deps.existsInRepo !== 'function' || !Array.isArray(deps.trackedBasenames)) {
    return decline('project-root-unresolved');
  }
  if (!task || typeof task !== 'object') return decline('flag-not-eligible');

  const flag = task.stalenessFlag;
  if (!flag || flag.disposition !== 'retire' || flag.confidence !== 'high' || flag.reason !== 'invalid-premise') {
    return decline('flag-not-eligible');
  }

  const text = bodyText(task);
  const createTargets = new Set();
  for (const m of text.matchAll(CREATE_TARGET_RE)) createTargets.add(m[1].trim());

  const named = [];
  for (const m of text.matchAll(BACKTICK_RE)) {
    const token = m[1].trim();
    if (looksLikePath(token) && !named.includes(token)) named.push(token);
  }
  if (named.length === 0) return decline('no-named-paths');

  const remaining = named.filter((p) => !createTargets.has(p));
  if (remaining.length === 0) return decline('create-target');

  for (const p of remaining) {
    if (deps.existsInRepo(p)) return decline('premise-present', remaining.slice());
  }

  const tracked = new Set(deps.trackedBasenames);
  for (const p of remaining) {
    if (tracked.has(p.split('/').pop())) return decline('possible-rename', remaining.slice());
  }

  return { retire: true, reason: 'invalid-premise', checkedPaths: remaining.slice() };
}

module.exports = { absentPremiseRetireVerdict };
