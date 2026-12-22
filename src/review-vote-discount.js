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

// 3. missing-file-claim: the vote says a file does not exist or the draft's runs of it were fabricated, and every file path the vote names is either
//    created by the diff (--- /dev/null, or "new file mode") or exists in the repo under review (opts.fileExists). Seen 2026-12-09 on two review
//    rounds of the pipeline-ops sweep FF-1 part A: the fact-check marks a new test file as a create target, and the votes read that as "fabricated".
// 2026-12-14: also "is missing the <path> file" (a path right after 'missing', optionally 'the' / 'file' and quotes); 'missing' before anything that is not a path is not a file claim.
const MISSING_PATH = /\bmissing\s+(?:the\s+)?(?:file\s+)?[`'"]?(?:\/|\.{0,2}\/)?(?:[\w.-]+\/)*[\w.-]+\.(?:js|cjs|mjs|ts|tsx|jsx|py|sh|json|md|ya?ml|toml|txt|html|css)\b/i;
const MISSING_FILE = new RegExp(String.raw`\b(?:does not|doesn'?t|do not|don'?t|neither (?:file )?)\s*exists?\b|\bnot exist\b|\bfabricat|` + MISSING_PATH.source, 'i');
const FILE_PATH = /(?:^|[\s`'"(])((?:\/|\.{0,2}\/)?(?:[\w.-]+\/)*[\w.-]+\.(?:js|cjs|mjs|ts|tsx|jsx|py|sh|json|md|ya?ml|toml|txt|html|css))(?=[\s`'"),.:;]|$)/g;

function claimedMissingFiles(text) {
  const t = String(text || '');
  if (!MISSING_FILE.test(t)) return [];
  const files = new Set();
  for (const m of t.matchAll(FILE_PATH)) files.add(m[1].replace(/^\.\//, ''));
  return [...files];
}

function createdFiles(diffText) {
  const out = new Set();
  const lines = String(diffText || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const created = lines[i] === '--- /dev/null' || /^new file mode /.test(lines[i]);
    if (!created) continue;
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
      const m = lines[j].match(/^\+\+\+ b\/(.+)$/);
      if (m) { out.add(m[1].trim()); break; }
    }
  }
  return out;
}

function discountReason(text, diffText, opts = {}) {
  if (withdrawn(text)) return 'withdrawn: the vote retracts its own objection';
  const names = claimedNames(text);
  if (names.length && String(diffText || '').trim() && names.every((nm) => declaredBeforeUse(nm, diffText))) {
    return `undeclared-claim: ${names.join(', ')} declared in the diff before use`;
  }
  const files = claimedMissingFiles(text);
  if (files.length && String(diffText || '').trim()) {
    const created = createdFiles(diffText);
    const exists = typeof opts.fileExists === 'function' ? opts.fileExists : () => false;
    if (files.every((f) => created.has(f) || exists(f))) return `missing-file-claim: ${files.join(', ')} created by the diff or present in the repo`;
  }
  return null;
}

module.exports = { discountReason, withdrawn, claimedNames, declaredBeforeUse, claimedMissingFiles, createdFiles };
