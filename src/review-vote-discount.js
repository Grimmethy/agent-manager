'use strict';

// review-vote-discount.js -- two kinds of REJECT vote that must not count (agent-manager friction adhoc-review-votes-reject-a-correct-diff-...-1796781503395).
//
// Seen 2026-12-09 on four review rounds of one correct hand carry (pipeline-ops missing-trigger sweep FF-1): 2 of 3 votes rejected every round on a false
// "<name> is undefined / never declared / used before it is declared" claim about a test file that declares the name on the line before its use, and one
// REJECT vote's own reasoning said "... That's fine." and was still counted.
//
// discountReason(text, diffText) -> null (the vote counts as it is) or a short reason (the vote is not counted: classifyVote returns null for it, so it is
// not a real vote and the majority is computed from the others, the same path as a vote with no marker).
//   1. withdrawn: the reasoning retracts its own objection ("That's fine", "wait, let me re-read", "on closer inspection ... (is) fine/correct").
//   2. undeclared-claim: every name the vote calls undefined / undeclared / used before declaration is declared in the diff BEFORE its first use there
//      (const/let/var/function/class <name>, or a function parameter list containing it). A name with no declaration in the diff, or one first used above
//      its declaration, keeps the vote (a real ReferenceError or temporal-dead-zone bug still rejects).
// Deterministic: plain text checks on the vote and the diff, no model call.

const WITHDRAWN = [
  /\bthat'?s (actually )?fine\b/i,
  /\bwait,? let me re-?read\b/i,
  /\bon closer (inspection|reading),? (it|this|that) (is|looks) (fine|correct)\b/i,
  /\bactually,? (it|this|that) (is|looks) (fine|correct)\b/i,
];

// "`x` is undefined", "undefined variable `x`", "x is never declared/defined", "uses `x` ... before it is declared"
const CLAIMS = [
  /undefined (?:variable|name|identifier)(?: reference)? \(?[`'"]?([A-Za-z_$][\w$]*)[`'"]?\)?/gi,
  /[`'"]([A-Za-z_$][\w$]*)[`'"]? (?:is|was) (?:undefined|never (?:declared|defined)|not (?:declared|defined))/gi,
  /\b(?:uses?|references?) [`'"]?([A-Za-z_$][\w$]*)[`'"]?[^.]{0,80}?before it is (?:declared|defined)/gi,
  /[`'"]([A-Za-z_$][\w$]*)[`'"]?[^.]{0,40}?which is never (?:declared|defined)/gi,
];

function withdrawn(text) {
  return WITHDRAWN.some((re) => re.test(String(text || '')));
}

function claimedNames(text) {
  const names = new Set();
  for (const re of CLAIMS) {
    re.lastIndex = 0;
    for (const m of String(text || '').matchAll(re)) names.add(m[1]);
  }
  return [...names];
}

const escape = (s) => s.replace(/[$]/g, '\\$');

// The lines of the change as they will be (added and context lines; removed lines dropped), so 'before' means before in the new file text.
function newLines(diffText) {
  return String(diffText || '').split('\n').filter((l) => !l.startsWith('-') && !l.startsWith('---') && !l.startsWith('+++')).map((l) => (l.startsWith('+') || l.startsWith(' ') ? l.slice(1) : l));
}

// true when the name is declared in the diff and its first declaration comes before its first other use.
function declaredBeforeUse(name, diffText) {
  const n = escape(name);
  const decl = new RegExp(`\\b(?:const|let|var|function|class)\\s+${n}\\b|\\bfunction\\b[^(]*\\([^)]*\\b${n}\\b[^)]*\\)|\\(([^()]*\\b${n}\\b[^()]*)\\)\\s*=>`);
  const use = new RegExp(`(^|[^\\w$.])${n}\\b`);
  let declAt = -1;
  let useAt = -1;
  newLines(diffText).forEach((line, i) => {
    if (declAt < 0 && decl.test(line)) declAt = i;
    else if (useAt < 0 && use.test(line)) useAt = i;
  });
  return declAt >= 0 && (useAt < 0 || declAt <= useAt);
}

function discountReason(text, diffText) {
  if (withdrawn(text)) return 'withdrawn: the vote retracts its own objection';
  const names = claimedNames(text);
  if (names.length && String(diffText || '').trim() && names.every((nm) => declaredBeforeUse(nm, diffText))) {
    return `undeclared-claim: ${names.join(', ')} declared in the diff before use`;
  }
  return null;
}

module.exports = { discountReason, withdrawn, claimedNames, declaredBeforeUse };
