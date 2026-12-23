'use strict';

// Draft stub check (step 1 of 6): pure detection helpers for the review step. src/review-early-gates.js imports it (stubMarkerGate); later steps wire in the rest.
//
// findStubMarkers(addedLines): added lines that read like a stub or placeholder. Comment lines are NOT skipped (TODO lives in comments).
// findAcceptanceFailures(draftText): Acceptance-block bullets that report FAIL, PARTIAL, NOT MET or UNMET, or say the asked thing was not written, not added or not done.
// An expected FAIL in a fails-before or mutant line (before/after/as intended/as expected/mutant) is not reported. One hit when the block cannot be found.
//
// Input shape: the added-line shape from review-inert.js parseDiffFiles, [{ line, text }]. Plain strings are also accepted
// (the 1-based index becomes lineNo) so callers holding only text can use it.
// The Acceptance block format mirrors parseAcceptanceBlock in src/acceptance-criteria.js (an 'Acceptance:' header line, then bullets).
// Never throws.

const STUB_MARKERS = ['placeholder', 'for now', 'in a real implementation', 'TODO'];

const MISSING_ACCEPTANCE_MARKER = 'missing-acceptance-block';

const ACCEPTANCE_HEADER_RE = /^\s*Acceptance:\s*$/i;
const BULLET_RE = /^\s*(?:[-*]|\d+[.)])\s+(.+)$/;

function findStubMarkers(addedLines) {
  const hits = [];
  if (!Array.isArray(addedLines)) return hits;
  addedLines.forEach((entry, i) => {
    let lineNo = i + 1;
    let text;
    if (typeof entry === 'string') {
      text = entry;
    } else if (entry && typeof entry === 'object') {
      text = entry.text;
      if (Number.isFinite(entry.line)) lineNo = entry.line;
    }
    if (typeof text !== 'string') return;
    const lower = text.toLowerCase();
    const marker = STUB_MARKERS.find((m) => lower.includes(m.toLowerCase()));
    if (marker) hits.push({ lineNo, line: text, marker });
  });
  return hits;
}

const RESULT_FAIL_RE = /\bFAIL\b/i;
const RESULT_OTHER_RE = /\b(?:PARTIAL|NOT MET|UNMET)\b/i;
const NOT_DONE_RE = /\bnot (?:written|added|done)\b/i;
const EXPECTED_FAIL_RE = /\b(?:before|after|as intended|as expected|mutant)\b/i;

// Per-bullet rule: report a bullet with a PARTIAL/NOT MET/UNMET token or a not-written/added/done phrase. A FAIL alone is reported unless it is the expected half of a fails-before or mutant check.
function isAcceptanceFailureBullet(text) {
  if (NOT_DONE_RE.test(text) || RESULT_OTHER_RE.test(text)) return true;
  return RESULT_FAIL_RE.test(text) && !EXPECTED_FAIL_RE.test(text);
}

function findAcceptanceFailures(draftText) {
  const lines = String(draftText == null ? '' : draftText).split('\n');
  const headerIdx = lines.findIndex((l) => ACCEPTANCE_HEADER_RE.test(l));
  if (headerIdx < 0) return [{ lineNo: 0, line: '', marker: MISSING_ACCEPTANCE_MARKER }];
  const hits = [];
  let seen = 0;
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const text = lines[i];
    if (!text.trim() || !BULLET_RE.test(text)) { if (seen) break; else continue; }
    seen += 1;
    if (isAcceptanceFailureBullet(text)) hits.push({ lineNo: i + 1, line: text, marker: 'FAIL' });
  }
  return hits;
}

module.exports = { findStubMarkers, findAcceptanceFailures, STUB_MARKERS, MISSING_ACCEPTANCE_MARKER };
