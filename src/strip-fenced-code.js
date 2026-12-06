'use strict';

// Pure helper: removes triple-backtick and tilde fenced code blocks from text.
// No I/O, no model calls.
//
// Rules:
// - An opening fence is a line whose first non-space characters are 3+ backticks or 3+ tildes.
// - A closing fence uses the same character, at least the opening length, and nothing else
//   on the line but optional trailing whitespace.
// - Each complete fenced block (delimiters included) is replaced by a single empty line.
// - Unclosed fence: the rest of the text, from the opening fence to end-of-text, is treated
//   as fenced and replaced by a single empty line. This is the conservative choice for
//   VERDICT extraction: an approval inside an unclosed fence is removed rather than trusted.
//   Never throws.

const OPEN_RE = /^\s*(`{3,}|~{3,})/;

function stripFencedCode(text) {
  if (typeof text !== 'string') return text;
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const open = lines[i].match(OPEN_RE);
    if (!open) {
      out.push(lines[i]);
      i++;
      continue;
    }
    const fence = open[1];
    const ch = fence[0];
    let j = i + 1;
    let closed = false;
    while (j < lines.length) {
      const t = lines[j].trim();
      if (t.length >= fence.length && t[0] === ch && t.split('').every((c) => c === ch)) {
        closed = true;
        break;
      }
      j++;
    }
    // Block spans i..j (closing line included when closed); unclosed runs to end-of-text.
    out.push('');
    i = closed ? j + 1 : lines.length;
  }
  return out.join('\n');
}

module.exports = { stripFencedCode };
