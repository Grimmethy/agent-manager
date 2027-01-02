'use strict';

// Pure coverage check for decompose answers (no model call, timer, or file read).
//
// requiredNames(requestRawText) pulls the names a decomposition must carry out of the
// request's own lines: each FAILURE STATES entry and the live-check line.
// coverageGaps(requiredNames, pieces) reports which of those names no piece mentions
// (missing) and which more than one piece mentions (duplicated), by case- and
// whitespace-normalized substring match against each piece's rawText.

const FAILURE_HEADER_RE = /^\s*(?:[-*]\s+)?(?:#{1,6}\s+)?failure[ -]states(?:\s+and\s+responses)?\s*:?\s*(.*)$/i;
const LIVE_CHECK_RE = /^\s*(?:[-*]\s+)?(?:#{1,6}\s+)?live[ -]check\s*:\s*(.*)$/i;
const BULLET_RE = /^\s*(?:[-*\u2022\u00b7]|\d+[.)])\s+(.*)$/;

function normalize(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim();
}

function requiredNames(requestRawText) {
  if (typeof requestRawText !== 'string' || !requestRawText) return [];
  const out = [];
  const add = (s) => {
    const t = String(s || '').trim();
    if (t && !out.includes(t)) out.push(t);
  };
  let inSection = false;
  let sawBullet = false;
  for (const line of requestRawText.split(/\r?\n/)) {
    if (inSection) {
      const trimmed = line.trim();
      if (!trimmed) {
        if (sawBullet) inSection = false;
        continue;
      }
      const b = BULLET_RE.exec(line);
      if (b) {
        sawBullet = true;
        add(b[1]);
        continue;
      }
      inSection = false; // a non-bullet line ends the section; fall through to re-check it
    }
    const h = FAILURE_HEADER_RE.exec(line);
    if (h) {
      for (const part of h[1].split(';')) add(part);
      inSection = true;
      sawBullet = false;
      continue;
    }
    const lc = LIVE_CHECK_RE.exec(line);
    if (lc) add(lc[1]);
  }
  return out;
}

function coverageGaps(names, pieces) {
  const list = Array.isArray(names) ? names : [];
  const texts = (Array.isArray(pieces) ? pieces : []).map((p) =>
    normalize(p && typeof p === 'object' && typeof p.rawText === 'string' ? p.rawText : ''));
  const missing = [];
  const duplicated = [];
  for (const name of list) {
    if (typeof name !== 'string') continue;
    const n = normalize(name);
    if (!n) continue;
    const count = texts.filter((t) => t.includes(n)).length;
    if (count === 0) missing.push(name);
    else if (count > 1) duplicated.push(name);
  }
  return { missing, duplicated };
}

// NUMBERED CRITERIA: the task's own numbered lines ("1. ...", "2) ..."), in order, number text stripped.
const NUMBERED_ITEM_RE = /^\s*\d+[.)]\s+/;

function numberedCriteria(taskText) {
  if (typeof taskText !== 'string' || !taskText) return [];
  return taskText
    .split(/\r?\n/)
    .filter((l) => NUMBERED_ITEM_RE.test(l))
    .map((l) => l.replace(NUMBERED_ITEM_RE, '').trim())
    .filter((s) => s.length > 0);
}

// One gap string per numbered criterion that no piece names. Each gap contains 'criterion N' (1-based).
// A criterion counts as named when some piece's rawText contains its text (normalized, same rule as coverageGaps).
function missingCriterionGaps(taskText, pieces) {
  const list = Array.isArray(pieces) ? pieces : [];
  const texts = list.map((p) =>
    normalize(p && typeof p === 'object' && typeof p.rawText === 'string' ? p.rawText : ''));
  const gaps = [];
  numberedCriteria(taskText).forEach((item, i) => {
    const n = normalize(item);
    if (!n) return;
    if (!texts.some((t) => t.includes(n))) {
      gaps.push(`criterion ${i + 1} "${item}" is named by no piece's rawText`);
    }
  });
  return gaps;
}

module.exports = { requiredNames, coverageGaps, numberedCriteria, missingCriterionGaps };
