'use strict';

// Shared fetched-content set: the one place that decides whether a path cited in
// a draft is grounded in the content the task actually fetched.
// Pure: no I/O, no network, no model calls.

// Copied from src/lib/cited-path-grounding.js:7 (CITE_RE is not exported there).
// Limit inherited from that regex: only js, py, md and json paths are matched.
const CITE_RE = /^([A-Za-z0-9_./-]+\.(?:js|py|md|json))(?::[\d,\s-]+)?(?:#[A-Za-z_][\w$]*)?$/;

function normalizePath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

function baseName(p) {
  const parts = normalizePath(p).split('/');
  return parts[parts.length - 1];
}

// fetched: array of strings or {path} records.
// Built once per task; returns {paths: Set, segments: Set}.
function buildContentSet(fetched) {
  if (!Array.isArray(fetched)) {
    throw new TypeError('buildContentSet: fetched must be an array');
  }
  const paths = new Set();
  const segments = new Set();
  for (const entry of fetched) {
    const raw = typeof entry === 'string' ? entry : entry && entry.path;
    if (typeof raw !== 'string' || raw === '') continue;
    const p = normalizePath(raw);
    paths.add(p);
    segments.add(baseName(p));
  }
  return { paths, segments };
}

// Returns backticked path citations (suffixes :line and #symbol stripped),
// in first-appearance order, deduplicated.
function extractCitations(draftText) {
  const out = [];
  const seen = new Set();
  if (typeof draftText !== 'string') return out;
  const tickRe = /`([^`\s]+)`/g;
  let m;
  while ((m = tickRe.exec(draftText)) !== null) {
    const cm = CITE_RE.exec(m[1]);
    if (!cm) continue;
    const p = normalizePath(cm[1]);
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

// Returns the citations whose full path AND final segment are both absent
// from contentSet. A citation is grounded if either check passes.
function findUngrounded(citations, contentSet) {
  if (!Array.isArray(citations)) return [];
  const paths = (contentSet && contentSet.paths) || new Set();
  const segments = (contentSet && contentSet.segments) || new Set();
  return citations.filter((c) => {
    const p = normalizePath(c);
    return !paths.has(p) && !segments.has(baseName(p));
  });
}

module.exports = { buildContentSet, extractCitations, findUngrounded };
