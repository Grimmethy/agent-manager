'use strict';

// review-vote-discount.js -- four kinds of REJECT vote (withdrawn, undeclared-claim, missing-file-claim, split-no-code; see 3 and 4 below) that must not count (agent-manager friction adhoc-review-votes-reject-a-correct-diff-...-1796781503395).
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

// 4. split-no-code: the draft under review is a split (opts.isSplit, set by review-vote-decision.js when task.adhocResolution === 'decompose') and the
//    vote's ONLY objection is that the draft has no code, no diff, no file content or does not implement its sub-tasks. A split has no code by design
//    (ADHOC_DECOMPOSE_GUIDANCE in src/task-sources.js), but the local reviewer often rejects it for exactly that. KEEP-FIRST: a vote that also names
//    something a split can really get wrong (a deliverable no sub-task covers, something uncovered / left out / missing / dropped / stale /
//    contradicted, a piece too vague or too large, pieces in the wrong order) always counts. The bare words 'decomposition' / 'decompose' are NOT
//    a no-code signal: a vote must say no code / no diff / does not implement explicitly. When unsure, the vote counts.
const SPLIT_NO_CODE = [
  /\bno\s+(?:actual\s+)?(?:implementation\s+)?(?:code|diffs?|file\s+content|files\s+written)\b/i,
  /\brather\s+than\s+(?:a\s+)?diff\b/i,
  /\b(?:does|do)\s+not\s+(?:actually\s+)?implement\b/i,
  /\bwith(?:out)?\s+no\s+(?:actual\s+)?code\b/i,
];
const SPLIT_REAL_OBJECTION = [
  /\bno\s+(?:sub[-\s]?tasks?|pieces?)\b/i,
  /\buncovered\b/i,
  /\bnot\s+covered\b/i,
  /\b(?:do|does|did)\s+not\s+cover\b/i,
  /\bfail(?:s|ed)?\s+to\s+cover\b/i,
  /\bleaves?\b/i,
  /\bleft\s+out\b/i,
  /\bnever\b/i,
  /\bmissing\b/i,
  /\bomit(?:s|ted)?\b/i,
  /\bstale\b/i,
  /\binconsistent\b/i,
  /\bunbuilt\b/i,
  /\bconditional\b/i,
  /\bcontradict(?:s|ion|ed)?\b/i,
  /\bdrop(?:s|ped)?\b/i,
  /\btoo\s+(?:vague|large|big|broad)\b/i,
  /\b(?:wrong|out\s+of)\s+order\b/i,
];

function splitNoCodeOnly(text) {
  const t = String(text || '');
  if (SPLIT_REAL_OBJECTION.some((re) => re.test(t))) return false;
  return SPLIT_NO_CODE.some((re) => re.test(t));
}

// Objections other than the named-identifier claim itself (the claim's own wording is removed first). A vote with one of these is not discounted.
const OTHER_OBJECTION = /\b(?:wrong|bug|incorrect|broken|breaks?|fails?|failed|missing|omits?|omitted|unsafe|regress\w*|crash\w*|drops?|dropped|lost|corrupt\w*|migration)\b/i;

function hasOtherObjection(text) {
  let rest = String(text || '');
  for (const re of CLAIMS) rest = rest.replace(re, ' ');
  return OTHER_OBJECTION.test(rest);
}

const { parseAbsenceClaim, lookupName, hasRecordedFound } = require('./review-claim-lookup.js');

// 5. absence-claim: the vote says a named function, class, method or constant "has no such" / "does not exist" in a file. The lookup reads that file on disk
//    with the lines the diff adds to it. A declaration found there returns declaration-found; a repeat of an earlier found claim in opts.history returns
//    repeat-claim; not-found, unreadable, no file named, or any throw returns null so the REJECT counts. No model call is made.
function absenceDiscount(text, diffText, opts) {
  try {
    const claim = parseAbsenceClaim(text);
    if (!claim || !claim.name || !claim.file) return null;
    const found = lookupName({ name: claim.name, file: claim.file, repoRoot: opts.repoRoot, diff: diffText });
    if (found.status !== 'found') return null;
    if (hasRecordedFound(opts.history, claim.name, claim.file)) return `repeat-claim: ${claim.name} in ${claim.file} was already found (${found.kind} at line ${found.line})`;
    return `declaration-found: ${claim.name} ${claim.file}:${found.line} (${found.kind})`;
  } catch (_) {
    return null;
  }
}

function discountReason(text, diffText, opts = {}) {
  if (withdrawn(text)) return 'withdrawn: the vote retracts its own objection';
  const names = claimedNames(text);
  const onlyUndeclared = names.length > 0 && String(diffText || '').trim() !== '' && !hasOtherObjection(text);
  if (onlyUndeclared && names.every((nm) => declaredBeforeUse(nm, diffText))) {
    return `undeclared-claim: ${names.join(', ')} declared in the diff before use`;
  }
  const files = claimedMissingFiles(text);
  if (files.length && String(diffText || '').trim()) {
    const created = createdFiles(diffText);
    const exists = typeof opts.fileExists === 'function' ? opts.fileExists : () => false;
    if (files.every((f) => created.has(f) || exists(f))) return `missing-file-claim: ${files.join(', ')} created by the diff or present in the repo`;
  }
  if (opts && opts.isSplit === true && splitNoCodeOnly(text)) return 'split-no-code: the only objection is that a split draft has no code or diff';
  const absence = absenceDiscount(text, diffText, opts || {});
  if (absence) return absence;
  return null;
}

module.exports = { discountReason, withdrawn, claimedNames, declaredBeforeUse, claimedMissingFiles, createdFiles, splitNoCodeOnly, SPLIT_NO_CODE, SPLIT_REAL_OBJECTION };
