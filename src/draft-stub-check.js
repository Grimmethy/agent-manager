'use strict';

// Draft stub check (step 1 of 6): pure detection helpers for the review step. src/review-early-gates.js imports it (stubMarkerGate); later steps wire in the rest.
//
// findStubMarkers(addedLines): added lines that read like a stub or placeholder. Comment lines are NOT skipped (TODO lives in comments).
// findAcceptanceFailures(draftText): Acceptance-block lines that report FAIL, or one hit when the block cannot be found.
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
    if (text.includes('FAIL')) hits.push({ lineNo: i + 1, line: text, marker: 'FAIL' });
  }
  return hits;
}

module.exports = { findStubMarkers, findAcceptanceFailures, STUB_MARKERS, MISSING_ACCEPTANCE_MARKER };
