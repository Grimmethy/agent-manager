'use strict';

// Pure helpers for the principle error-path check: no I/O, no timers, no model calls.

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
// An error path opener: a catch, a throw, or an `if (err)` / `if (error)` branch.
const ERROR_PATH_RE = /\bcatch\b|\bthrow\b|\bif\s*\(\s*(?:err|error)\b/;
// A log-only line (console.* or logger.*) is never a response, even if its text says "return".
const LOG_ONLY_RE = /^\s*(?:console|logger)\./;
const RESPONSE_RE = /\breturn\b|\bthrow\b|\b(?:res|reply)\.(?:status|send|json|end|sendStatus)\b|\.status\s*\(|\breject\s*\(|\bnext\s*\(/;
const ROUTE_RE = /\b(?:app|router|route)\.(?:get|post|put|patch|delete|all|use)\s*\(/;
const CLAIM_RE = /((?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]+):(\d+)\b/g;
const NO_FILE_CLAIM_RE = /(?:^|\s)(?::\d+|line\s+\d+)\b/i;

// Walk a unified diff. Returns the hunks (new-side start and count, and the added
// lines with their new-side line numbers) and the hunk headers that did not parse.
function walkDiff(diffText) {
  const lines = String(diffText == null ? '' : diffText).split('\n');
  const hunks = [];
  const malformed = [];
  let file = null;
  let hunk = null;

  for (const raw of lines) {
    if (raw.startsWith('diff --git ')) {
      file = null;
      hunk = null;
      continue;
    }
    if (hunk === null && raw.startsWith('+++ ')) {
      const m = /^\+\+\+ (?:b\/)?(\S+)/.exec(raw);
      file = m && m[1] !== '/dev/null' ? m[1] : null;
      continue;
    }
    if (raw.startsWith('@@')) {
      const m = HUNK_RE.exec(raw);
      if (!m) {
        malformed.push({ file, line: null, skipped: true, reason: 'unparseable hunk header', text: raw });
        hunk = null;
        continue;
      }
      const start = parseInt(m[3], 10);
      hunk = {
        file,
        start,
        count: m[4] === undefined ? 1 : parseInt(m[4], 10),
        next: start,
        entries: [],
      };
      hunks.push(hunk);
      continue;
    }
    if (hunk === null) continue;
    if (raw.startsWith('+')) {
      hunk.entries.push({ lineNo: hunk.next, text: raw.slice(1) });
      hunk.next++;
    } else if (raw.startsWith(' ')) {
      hunk.next++;
    }
    // Removed lines and "No newline" markers do not advance the new-side counter.
  }
  return { hunks, malformed };
}

// New-side line ranges per file, from the hunk headers.
function newSideRanges(hunks) {
  const ranges = {};
  for (const h of hunks) {
    if (!h.file || h.count === 0) continue;
    if (!ranges[h.file]) ranges[h.file] = [];
    ranges[h.file].push({ start: h.start, end: h.start + h.count - 1 });
  }
  return ranges;
}

/**
 * Find each added error path (a + line containing catch or throw) in a unified diff.
 * A response is a return, throw, res.status/send/json/end, reject or next call found on
 * the error line or the added lines after it, up to the next error path. A log-only line
 * is not a response. hasRoute is true when the same hunk registers an app/router route.
 * Malformed hunk headers are returned as records with skipped: true.
 * @param {string} diffText
 * @returns {Array<object>} records {file, line, hasResponse, hasRoute} or {file, line, skipped, reason, text}
 */
function findErrorPaths(diffText) {
  const { hunks, malformed } = walkDiff(diffText);
  const records = malformed.slice();
  for (const hunk of hunks) {
    const entries = hunk.entries;
    const hunkHasRoute = entries.some((e) => ROUTE_RE.test(e.text));
    for (let k = 0; k < entries.length; k++) {
      if (!ERROR_PATH_RE.test(entries[k].text)) continue;
      let hasResponse = false;
      for (let j = k; j < entries.length; j++) {
        if (!LOG_ONLY_RE.test(entries[j].text) && RESPONSE_RE.test(entries[j].text)) {
          hasResponse = true;
          break;
        }
        if (j > k && ERROR_PATH_RE.test(entries[j].text)) break;
      }
      records.push({ file: hunk.file, line: entries[k].lineNo, hasResponse, hasRoute: hunkHasRoute });
    }
  }
  return records;
}

/**
 * Check Acceptance file:line claims against the new-side hunk ranges of a diff.
 * Returns the claims outside those ranges, the ranges, and the lines that name a line
 * number but no file path (skipped, not an error).
 * @param {string} acceptanceText
 * @param {string} diffText
 * @returns {{outside: Array<{file: string, line: number, text: string}>, ranges: object, skipped: Array<{text: string, reason: string}>}}
 */
function checkAcceptanceLineClaims(acceptanceText, diffText) {
  const { hunks } = walkDiff(diffText);
  const ranges = newSideRanges(hunks);
  const outside = [];
  const skipped = [];
  const lines = String(acceptanceText == null ? '' : acceptanceText).split('\n');
  for (const raw of lines) {
    const text = raw.trim();
    let found = false;
    for (const m of text.matchAll(CLAIM_RE)) {
      found = true;
      const file = m[1];
      const line = parseInt(m[2], 10);
      const inside = (ranges[file] || []).some((r) => line >= r.start && line <= r.end);
      if (!inside) outside.push({ file, line, text });
    }
    if (!found && NO_FILE_CLAIM_RE.test(text)) {
      skipped.push({ text, reason: 'no file path' });
    }
  }
  return { outside, ranges, skipped };
}

module.exports = { findErrorPaths, checkAcceptanceLineClaims };
