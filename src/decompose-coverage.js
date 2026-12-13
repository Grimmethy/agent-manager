'use strict';

// Decompose coverage: every failure state and the live check a request names must land in a piece.
//
// SAW 2026-12-13: ranking entry FF-2 attempt 2 split into four pieces; the gates then blocked the plan because the
// route-refusal and rank-sync-failure findings named in the request's "Failure states:" line, and the required
// "Live check:", appeared in no piece. This module reads those two lines from the request text and
//   - states the rule in the decompose prompt (coverageRuleText), and
//   - checks the returned sub-task array before it is filed (checkDecomposeCoverage): a split in which a named
//     failure state or the live check is in no piece is sent back ONCE with the missing ones named. The second time
//     (task.decomposeCoverageSentBack is set) the split passes with an advisory, so a lane is never looped on this.
//
// No model call, no I/O. A throwing check is advisory at its caller (src/local-draft.js) and never blocks a draft.
// Kill switch: AGENT_MANAGER_DECOMPOSE_COVERAGE_CHECK=false.
//
// Failure states and who responds (P-4):
//   - the request text is absent or has neither line: nothing to check, the split passes unchanged;
//   - a piece has no rawText: it names nothing, the other pieces are still checked;
//   - a named item is in no piece: the draft is blocked with the missing items named, the reject-retry loop re-asks once;
//   - the same task comes back with the item still missing: the split passes with an advisory history line and the
//     plan review (which reads the same lines) is the next responder.
// An item named in two pieces is not refused: the rule asks for at least one piece to carry it, and a duplicate is
// reported as an advisory only.

const KEY_RE = /\b(?:Live check|LIVE CHECK|Failure states?|FAILURE STATES?|ACCEPTANCE|WANTED|SAW|COST|Repo|Milestone \d+)\s*:/gi;
const MAX_NAMED = 100;   // characters of one missing item quoted in the reason (display only)

function isEnabled() {
  return process.env.AGENT_MANAGER_DECOMPOSE_COVERAGE_CHECK !== 'false';
}

function requestTextOf(task) {
  const ctx = (task && task.promptContext) || {};
  if (typeof ctx === 'string') return ctx;
  return String(ctx.rawText || (task && task.rawText) || '');
}

// The text after `key:` up to the next key (or end of line), for every occurrence of the key.
function valuesAfter(text, keyRe) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const marks = [];
    let m;
    KEY_RE.lastIndex = 0;
    while ((m = KEY_RE.exec(line))) marks.push({ at: m.index, end: m.index + m[0].length, key: m[0] });
    marks.forEach((mk, i) => {
      if (!keyRe.test(mk.key)) return;
      const stop = i + 1 < marks.length ? marks[i + 1].at : line.length;
      const v = line.slice(mk.end, stop).trim();
      if (v) out.push(v);
    });
  }
  return out;
}

function splitItems(value) {
  return value.split(/;|\n|\s\(\d+\)\s|\s\d+\)\s/).map((s) => s.trim().replace(/^[-*\d.()\s]+/, '').replace(/[.\s]+$/, '').trim()).filter((s) => s.length >= 3);
}

// { failureStates: [string], liveChecks: [string] } named in the request text.
function requestRequirements(task) {
  const text = requestTextOf(task);
  const failureStates = [];
  for (const v of valuesAfter(text, /^failure states?\s*:$/i)) failureStates.push(...splitItems(v));
  const liveChecks = valuesAfter(text, /^live check\s*:$/i).map((s) => s.replace(/[.\s]+$/, '')).filter((s) => s.length >= 3);
  return { failureStates, liveChecks };
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function significantWords(s) {
  return [...new Set(norm(s).split(' ').filter((w) => w.length >= 4))];
}

// Is `item` named in `pieceText`: its words verbatim, or at least 70% of its words of 4+ letters.
function namedIn(item, pieceText) {
  const hay = ` ${norm(pieceText)} `;
  const needle = norm(item);
  if (!needle) return true;
  if (hay.includes(` ${needle} `)) return true;
  const words = significantWords(item);
  if (!words.length) return false;
  const have = words.filter((w) => hay.includes(` ${w}`)).length;
  return have / words.length >= 0.7;
}

// Missing items: [{ kind, text }] for every named item that no piece carries.
function findMissingCoverage(task, pieces) {
  const req = requestRequirements(task);
  const texts = (Array.isArray(pieces) ? pieces : []).map((p) => String((p && p.rawText) || ''));
  const items = [
    ...req.failureStates.map((text) => ({ kind: 'failure state', text })),
    ...req.liveChecks.map((text) => ({ kind: 'live check', text })),
  ];
  const missing = [];
  const duplicated = [];
  for (const it of items) {
    const n = texts.filter((t) => namedIn(it.text, t)).length;
    if (n === 0) missing.push(it);
    else if (n > 1) duplicated.push(it);
  }
  return { missing, duplicated, total: items.length };
}

// null = pass, nothing to say. { verdict:'blocked', reason, markSentBack:true } = send back once.
// { verdict:'pass', advisories } = passes with a note.
function checkDecomposeCoverage(task, pieces) {
  if (!isEnabled()) return null;
  const { missing, duplicated, total } = findMissingCoverage(task, pieces);
  if (!total) return null;
  const clip = (s) => (s.length > MAX_NAMED ? `${s.slice(0, MAX_NAMED)}...` : s);
  if (missing.length) {
    const names = missing.map((m) => `${m.kind} "${clip(m.text)}"`).join('; ');
    if (task && task.decomposeCoverageSentBack) {
      return { verdict: 'pass', advisories: [`decompose coverage (already sent back once, passing): no piece names ${names}`] };
    }
    return {
      verdict: 'blocked',
      markSentBack: true,
      missing,
      reason: `Decompose coverage: the request names items that no piece carries: ${names}. Name each in the rawText of exactly one piece (the piece that builds or checks it), then answer again.`,
    };
  }
  if (duplicated.length) {
    return { verdict: 'pass', advisories: [`decompose coverage: named in more than one piece: ${duplicated.map((d) => `${d.kind} "${clip(d.text)}"`).join('; ')}`] };
  }
  return null;
}

// The rule as prompt text. The static sentence is always present; the items follow when the request names any.
const COVERAGE_RULE = 'If the request lists "Failure states:" or a "Live check:", every failure state and the live check must be named in the rawText of exactly one piece; a split that leaves one out is sent back.';

function coverageRuleText(task) {
  if (!isEnabled()) return '';
  let req;
  try { req = requestRequirements(task); } catch { return COVERAGE_RULE; }
  const lines = [
    ...req.failureStates.map((s, i) => `  failure state ${i + 1}: ${s}`),
    ...req.liveChecks.map((s) => `  live check: ${s}`),
  ];
  return lines.length ? `${COVERAGE_RULE} This request names:\n${lines.join('\n')}` : COVERAGE_RULE;
}

module.exports = { checkDecomposeCoverage, findMissingCoverage, requestRequirements, coverageRuleText, namedIn, COVERAGE_RULE };
