'use strict';

// Source-side instruction for the local drafter. It mirrors the tier-4 grounded-value
// check in src/fact-checker.js (URL_RE, GIS_FIELD_RE, PLACEHOLDER_RE and
// NEW_DECLARATION_RE), so the drafter is told the same rule the gate enforces.
// Pure: no I/O, no state, no model call. Never throws.

const COMPILE_RESULT_RE = /compile/i;

const COMPILE_UNKNOWN_LINE =
  "If the grounding has no compile result, report the compile status as 'unknown'.";

const FIXED_RULE_LINES = [
  'No ALLCAPS_UNDERSCORE value and no URL may be stated as fact unless that exact token appears in the grounding.',
  'Placeholders the prompt tells you to use (such as example.com, TODO, TBD, XXXX, or x.y.z) are allowed.',
  'A name the draft itself declares on an added line may be used.',
  'Keep the wording plain text. Do not invent tool calls or file paths.',
];

function groundingRule(groundingText) {
  try {
    const text = typeof groundingText === 'string' ? groundingText : '';
    const lines = [];
    if (!COMPILE_RESULT_RE.test(text)) lines.push(COMPILE_UNKNOWN_LINE);
    lines.push(...FIXED_RULE_LINES);
    return lines.join('\n');
  } catch (_err) {
    return [COMPILE_UNKNOWN_LINE, ...FIXED_RULE_LINES].join('\n');
  }
}

module.exports = { groundingRule };
