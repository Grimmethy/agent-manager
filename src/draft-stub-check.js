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

// Added-line stub check (stub-gate repair): only lines the draft ADDS count. A line is a hit only when it is a real stub:
// (a) a comment body that leads with TODO/FIXME, or with 'for now' / 'in a real implementation' / 'placeholder', or
// (b) 'placeholder' used as a string value or a declared name in code. UI attribute names (placeholder="...") are stripped
// first. Any other line that merely contains a marker word (prose, quoted text, a comment discussing the word) is returned
// in `skipped` and never blocks.

const UI_PLACEHOLDER_RE = /(?:\bdata-)?\bplaceholder\s*=\s*(?:"[^"]*"|'[^']*')|::?placeholder\b/gi;
const COMMENT_LEADERS = ['//', '/*', '<!--', '#'];
const LEAD_TODO_RE = /^(TODO|FIXME)\b/;
const LEAD_WORDS_RE = /^(for now|in a real implementation|placeholder)\b/i;
const CODE_PLACEHOLDER_RE = /(["'`])placeholder\1|\b(?:function|const|let|var|class)\s+placeholder\b/i;

function commentStart(s) {
  let best = -1;
  for (const leader of COMMENT_LEADERS) {
    const i = s.indexOf(leader);
    if (i >= 0 && (best < 0 || i < best)) best = i;
  }
  return best;
}

function classifyAddedLine(text) {
  const stripped = text.replace(UI_PLACEHOLDER_RE, ' ');
  const at = commentStart(stripped);
  const code = at < 0 ? stripped : stripped.slice(0, at);
  let comment = '';
  if (at >= 0) comment = stripped.slice(at).replace(/^(\/\/|\/\*|<!--|#)\s*/, '').replace(/^\*+\s*/, '');
  else if (/^\s*\*(?!\/)/.test(stripped)) comment = stripped.replace(/^\s*\*+\s*/, '');
  const todo = LEAD_TODO_RE.exec(comment);
  if (todo) return { marker: todo[1] };
  const lead = LEAD_WORDS_RE.exec(comment);
  if (lead) return { marker: lead[1].toLowerCase() };
  if (CODE_PLACEHOLDER_RE.test(code)) return { marker: 'placeholder' };
  return null;
}

// Added lines of a unified diff: { file, lineNo (new-file line), text }. Removed and context lines never count.
function diffAddedLines(diffText) {
  const out = [];
  let file = null;
  let newLine = 0;
  let inHunk = false;
  String(diffText).split('\n').forEach((raw) => {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('diff --git ')) { inHunk = false; return; }
    if (line.startsWith('+++ ')) {
      const m = /^\+\+\+ (?:b\/)?(.*)$/.exec(line);
      if (m && m[1].trim() !== '/dev/null') file = m[1].trim();
      inHunk = false;
      return;
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) { newLine = Number(h[1]); inHunk = true; return; }
    if (!inHunk) return;
    if (line.startsWith('+')) { out.push({ file, lineNo: newLine, text: line.slice(1) }); newLine += 1; }
    else if (line.startsWith(' ')) newLine += 1;
  });
  return out;
}

// Fenced code blocks of a response, as added lines (a whole-file draft). Prose outside fences is never returned.
function fencedAddedLines(text) {
  const out = [];
  const re = /```[^\n]*\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const contentStart = m.index + m[0].indexOf('\n') + 1;
    const base = (text.slice(0, contentStart).match(/\n/g) || []).length;
    m[1].split('\n').forEach((t, i) => out.push({ file: null, lineNo: base + i + 1, text: t }));
  }
  return out;
}

function addedLinesOf({ rawDiff, text }) {
  if (typeof rawDiff === 'string' && rawDiff.trim()) {
    try { return diffAddedLines(rawDiff); } catch (e) { return fencedAddedLines(String(text || '')); }
  }
  const body = String(text == null ? '' : text);
  if (/^\+\+\+ /m.test(body)) {
    try { return diffAddedLines(body); } catch (e) { return fencedAddedLines(body); }
  }
  return fencedAddedLines(body);
}

// findAddedStubs({ rawDiff, text }) -> { hits, skipped }. hits: { file, lineNo, line, marker }. skipped: { file, lineNo, line } for
// added lines that contain a marker word but are not a real stub. Never throws.
function findAddedStubs(input) {
  const hits = [];
  const skipped = [];
  let added = [];
  try { added = addedLinesOf(input || {}); } catch (e) { return { hits, skipped }; }
  for (const a of added) {
    const hit = classifyAddedLine(a.text);
    if (hit) { hits.push({ file: a.file, lineNo: a.lineNo, line: a.text, marker: hit.marker }); continue; }
    if (STUB_MARKERS.some((m) => a.text.toLowerCase().includes(m.toLowerCase()))) {
      skipped.push({ file: a.file, lineNo: a.lineNo, line: a.text.trim().slice(0, 160) });
    }
  }
  return { hits, skipped };
}

module.exports = { findStubMarkers, findAddedStubs, findAcceptanceFailures, STUB_MARKERS, MISSING_ACCEPTANCE_MARKER };
