'use strict';

// Pure escalation validation and decision-first formatting. No I/O, no timers,
// no requires beyond built-ins.

const DECISION_RE = /^\s*Decision:\s*\S/m;
const OPTION_RE = /^\s*(?:[A-Z]\)|\d+\.)\s+\S/gm;

// Returns { ok, reason }. An escalation must state a decision and offer at
// least two explicit options; anything else is rejected with a reason.
function validateEscalation(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { ok: false, reason: 'empty escalation text' };
  }
  if (!DECISION_RE.test(text)) {
    return { ok: false, reason: 'no decision line' };
  }
  const options = text.match(OPTION_RE) || [];
  if (options.length < 2) {
    return { ok: false, reason: 'fewer than two explicit options' };
  }
  return { ok: true, reason: null };
}

// Builds escalation text with the decision first, then each option on its own
// line, in order. Nothing is placed before them.
function buildDecisionFirst({ decision, options }) {
  const lines = [`Decision: ${decision}`];
  (options || []).forEach((option, i) => {
    const text = String(option);
    lines.push(/^[A-Z]\)/.test(text) ? text : `${String.fromCharCode(65 + i)}) ${text}`);
  });
  return lines.join('\n');
}

module.exports = { validateEscalation, buildDecisionFirst };
