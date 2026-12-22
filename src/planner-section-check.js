'use strict';

// Pure plan section checker. No I/O, no timers, no model calls.
//
// Heading matching rules (documented and implemented here):
// - The plan is split into lines on \r?\n, so CRLF plans work.
// - A line matches a required heading when both the line and the heading are
//   trimmed of leading and trailing whitespace, then compared case-insensitively.
//   Trailing spaces are ignored and letter case is ignored.
// - Otherwise matching is exact: '## Principles extra' and '### Principles' do not match.

const REQUIRED_PLAN_SECTIONS = ['## Principles'];

function normalizeHeading(s) {
  return String(s).trim().toLowerCase();
}

// Returns { ok, missing }: `missing` lists each required heading (original spelling,
// input order) that no line of planText matched. `ok` is true when nothing is missing.
// Throws TypeError on wrong input types: that is a programming error, not a plan
// lacking sections.
function checkRequiredSections(planText, requiredHeadings) {
  if (typeof planText !== 'string') throw new TypeError('planText must be a string');
  if (!Array.isArray(requiredHeadings)) throw new TypeError('requiredHeadings must be an array');
  const present = new Set(planText.split(/\r?\n/).map(normalizeHeading));
  const missing = requiredHeadings.filter((h) => !present.has(normalizeHeading(h)));
  return { ok: missing.length === 0, missing };
}

module.exports = { REQUIRED_PLAN_SECTIONS, checkRequiredSections };
