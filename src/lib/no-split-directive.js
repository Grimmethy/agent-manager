// Detects a "Do NOT split" directive in task text.
// A task that carries its finished patch is one too (lib/exact-patch.js).
// The phrase counts only on a line outside backtick spans and outside
// double quotation marks. Ambiguous input resolves to forbidden: false.

// Two spellings: 'Do NOT split' and the all-capitals form the operator writes at the top of a one-piece task.
const { findExactPatch } = require('./exact-patch.js');

const PHRASE_RE = /\b(?:Do NOT split|DO NOT SPLIT)(?![\w-])/;

function detectNoSplitDirective(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { forbidden: false, line: null };
  }
  const patch = findExactPatch(text);
  if (patch) return { forbidden: true, line: patch.line };
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // An odd number of backticks leaves a span unclosed: ambiguous, skip.
    if (line.split('`').length % 2 === 0) continue;
    let rest = line.replace(/`[^`]*`/g, ' ');
    rest = rest.replace(/"[^"]*"/g, ' ').replace(/\u201c[^\u201d]*\u201d/g, ' ');
    // A quote mark left over is unmatched: ambiguous, skip.
    if (/["\u201c\u201d]/.test(rest)) continue;
    if (PHRASE_RE.test(rest)) return { forbidden: true, line: i + 1 };
  }
  return { forbidden: false, line: null };
}

module.exports = { detectNoSplitDirective };
