'use strict';

// Render a single test failure (string or object) into human-readable text.
// Objects from review-verify.js have { name, message, file } or { title, message, file }.
// Strings are test names. Always returns a non-empty string.

// Unwrap a failure's message field so an object message never renders as [object Object].
function unwrapMessageField(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object') {
    if (v.message != null) {
      const s = typeof v.message === 'string' ? v.message : String(v.message);
      if (s !== '[object Object]') return s;
      try { return JSON.stringify(v); } catch { return '[failure]'; }
    }
    try { return JSON.stringify(v); } catch { return '[failure]'; }
  }
  return String(v);
}

function renderFailureText(f) {
  if (f == null) return '';
  if (typeof f === 'string') return f.slice(0, 300);
  if (typeof f !== 'object') return String(f).slice(0, 300);
  const name = f.name || f.title || '';
  const message = unwrapMessageField(f.message);
  const file = f.file ? ` (${f.file})` : '';
  if (message) {
    return `${name}${file}: ${message}`.slice(0, 500);
  }
  if (name) return `${name}${file}`.slice(0, 300);
  // Fall back to JSON for nested error details
  try {
    return JSON.stringify(f).slice(0, 500);
  } catch {
    return '[failure]';
  }
}

// Render an array of failures into an array of readable strings.
function failedEntries(failures) {
  if (!Array.isArray(failures)) return [];
  return failures.map((f) => renderFailureText(f)).filter(Boolean);
}

// Summarize an array of failures into a single string suitable for inclusion in a block reason.
// Format: "test1, test2, test3" (capped at 5 entries, each capped at 100 chars).
function summarizeRunnerFailures(failures) {
  if (!Array.isArray(failures) || failures.length === 0) return '';
  const entries = failedEntries(failures);
  if (entries.length === 0) return '';
  const capped = entries.slice(0, 5).map((e) => e.slice(0, 100));
  return capped.join(', ');
}

module.exports = { renderFailureText, failedEntries, summarizeRunnerFailures, unwrapMessageField };
