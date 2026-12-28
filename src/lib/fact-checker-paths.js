'use strict';

// fact-checker-paths.js -- extracted from src/fact-checker.js ([[hub-task-integration]] node-module decompose).

function underNegatedHeading(text, idx) {
  const lines = text.split('\n');
  const lineNo = text.slice(0, idx).split('\n').length - 1;
  const bullet = /^\s*(?:[-*+]|\d+[.)])\s+/;
  if (!bullet.test(lines[lineNo] || '')) return false;
  let h = lineNo - 1;
  while (h >= 0 && lines[h].trim() !== '' && bullet.test(lines[h])) h -= 1;
  if (h < 0 || lines[h].trim() === '' || !/:\s*$/.test(lines[h])) return false;
  let end = lineNo;
  while (end + 1 < lines.length && lines[end + 1].trim() !== '') end += 1;
  return /\b(?:out of scope|not|never|don't)\b/i.test(lines.slice(h, end + 1).join('\n'));
}

function isUnsafeSplitPath(p) {
  const s = String(p).replace(/\\/g, '/');
  return s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.split('/').includes('..');
}

function normalizeSplitPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

function splitPieceList(task) {
  if (!task || typeof task !== 'object') return [];
  // An 'implemented' record is a finished change, not a split: it yields no create targets.
  if (task.adhocResolution === 'implemented') return [];
  const asList = (v) => {
    let parsed = v;
    if (typeof v === 'string') { try { parsed = JSON.parse(v); } catch (e) { return []; } }
    return Array.isArray(parsed) ? parsed : [];
  };
  const candidates = asList(task.candidateSplitProposals);
  const isSplit = task.adhocResolution !== 'implemented' && (task.adhocResolution === 'decompose' || candidates.length > 0);
  if (!isSplit) return [];
  const subTasks = asList(task.subTaskProposals);
  return subTasks.length > 0 ? subTasks : candidates;
}

module.exports = { underNegatedHeading, isUnsafeSplitPath, normalizeSplitPath, splitPieceList };
