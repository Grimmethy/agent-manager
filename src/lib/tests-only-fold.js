'use strict';
// A planned piece that only writes tests is folded into the piece whose code it tests, when a hub's pieces are created (src/apply-adhoc-diff.js queueSubTasks). Pure, no I/O.
//
// Why (feature 'feature work is lost when hubs are retired', item 6a; owner 2026-11-25: every piece carries its own tests): a tests-only piece is the most common stalled first
// piece (36 percent of stalled first pieces on 2026-11-25). Planned BEFORE its code it cannot pass, because the code does not exist yet; the piece asks a question or blocks, the
// hub worker retires the hub and the feature is lost (2026-11-29: three hubs in one day, one of them a five-line fix). Planned AFTER its code it lets the code piece land
// untested. Folding fixes every planner at once, at the one place all of them go through, without asking a model to plan again.
//
//   isTestFile(path)              -> the path is a test file (or a fixture folder of tests)
//   isTestsOnlyProposal(sub)      -> the piece writes tests and nothing else
//   planTestsOnlyFolds(subs, skip) -> Map(index of a tests-only piece -> index of the piece it is folded into)
//   foldedText(target rawText, [folded subs]) -> the target's text with each folded piece's tests appended

const TEST_FILE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|\.test\.sh$|(?:^|\/)test_[^/]+\.py$|_test\.py$|(?:^|\/)(?:tests?|__tests__|fixtures)\/)/i;
const isTestFile = (p) => typeof p === 'string' && TEST_FILE_RE.test(p.trim());

// With no declared files the title decides, strictly: a writing verb, then (within a few plain words, none of them 'and', 'with' or 'plus', which announce code as well) the
// word test or tests as the thing written: followed by for/of/to/in/covering/around, or ending the title. So 'tests-only ...' and 'test fixtures ...' do not count.
const TITLE_VERB = '(?:add|write|create|update|extend|expand|fix)';
const PLAIN_WORD = '(?!(?:and|with|plus)\\b)[\\w./\'`-]+';
const TITLE_RE = new RegExp(`^\\s*${TITLE_VERB}\\s+(?:${PLAIN_WORD}\\s+){0,6}?tests?(?:\\s+(?:for|of|to|in|covering|around)\\b.*|\\s*)$`, 'i');

function isTestsOnlyProposal(sub) {
  if (!sub || typeof sub !== 'object') return false;
  const files = Array.isArray(sub.files) ? sub.files.filter((f) => typeof f === 'string' && f.trim()) : [];
  if (files.length) return files.every(isTestFile);   // declared files are the piece's scope: they decide alone
  if (sub.kind === 'tests') return true;
  if (sub.kind) return false;
  return TITLE_RE.test(String(sub.title || ''));
}

// A test file pairs with the source it tests by name: src/lib/x.test.js -> src/lib/x.js, test_x.py -> x.py, x_test.py -> x.py.
function pairedSource(p) {
  const s = String(p).trim();
  const dir = s.includes('/') ? s.slice(0, s.lastIndexOf('/') + 1) : '';
  const base = s.slice(dir.length);
  const src = base.replace(/^test_/i, '').replace(/_test(\.py)$/i, '$1').replace(/\.(?:test|spec)(\.[a-z]+)$/i, '$1');
  return dir + src;
}
const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
// Two paths name the same file when the basenames match and, when both carry a directory, the directories match too.
function sameSourceFile(a, b) {
  if (baseOf(a) !== baseOf(b)) return false;
  const da = dirOf(a);
  const db = dirOf(b);
  return !da || !db || da === db;
}
// Source-like paths in a title or text: file.js, x.py, run.sh and so on.
const SOURCE_TOKEN_RE = /[\w./-]*[\w-]\.(?:[cm]?[jt]sx?|py|sh)(?![\w-])/gi;
// The source files a piece names: its declared files and the source-like paths in its title and text. A test file named counts as the source it pairs with.
function namedSources(sub) {
  if (!sub || typeof sub !== 'object') return [];
  const paths = Array.isArray(sub.files) ? sub.files.filter((x) => typeof x === 'string') : [];
  const text = `${sub.title || ''}\n${sub.rawText || ''}`;
  paths.push(...(text.match(SOURCE_TOKEN_RE) || []));
  return paths.map((p) => p.trim().replace(/^\.\//, '')).filter(Boolean).map((p) => (isTestFile(p) ? pairedSource(p) : p));
}

// Each tests-only piece goes to: the piece its `after` names, when that is a real code piece; else the one code piece that names the source file it tests (see namedSources; zero or several matches fall through); else the nearest code piece BEFORE it; else (a tests piece planned first) the
// nearest code piece AFTER it. `skip(sub)` names pieces that are not code pieces for another reason (verification-only ones). A hub with no code piece at all folds nothing.
function planTestsOnlyFolds(subs, skip = () => false) {
  const list = Array.isArray(subs) ? subs : [];
  const testsOnly = list.map((s) => isTestsOnlyProposal(s));
  const isTarget = (j) => j >= 0 && j < list.length && !testsOnly[j] && !skip(list[j]);
  const named = list.map((s) => namedSources(s));
  // The single code piece that names a source file this tests-only piece names or pairs with; none or several match: null, and the position decides.
  const nameMatch = (i) => {
    const hits = [];
    for (let j = 0; j < list.length; j++) if (isTarget(j) && named[j].some((y) => named[i].some((x) => sameSourceFile(x, y)))) hits.push(j);
    return hits.length === 1 ? hits[0] : null;
  };
  const folds = new Map();
  list.forEach((sub, i) => {
    if (!testsOnly[i]) return;
    let target = Number.isInteger(sub.after) && sub.after !== i && isTarget(sub.after) ? sub.after : null;
    if (target === null) target = nameMatch(i);
    for (let j = i - 1; target === null && j >= 0; j--) if (isTarget(j)) target = j;
    for (let j = i + 1; target === null && j < list.length; j++) if (isTarget(j)) target = j;
    if (target !== null) folds.set(i, target);
  });
  return folds;
}

function foldedText(rawText, folded) {
  let out = String(rawText || '');
  for (const f of folded || []) {
    out += `\n\nTESTS FOR THIS PIECE (planned as a separate tests-only piece, "${String(f.title || '').trim()}", and folded in here: write these tests in THIS piece, with the code they test):\n${String(f.rawText || '').trim()}`;
  }
  return out;
}

// The wiring queueSubTasks needs, kept here so that function stays short. Adds each tests-only fold to `foldTargets` (index -> surviving index), then re-points any OTHER fold
// (a verification-only proposal) that aimed at a piece which is now folded to that piece's own target; one that would end up aimed at itself is dropped. The targets of tests
// folds are code pieces, which never fold, so no chain or cycle can form. Returns { testsFolds, into }: `into` maps a surviving index to the tests-only proposals folded into it.
function mergeTestsOnlyFolds(subs, foldTargets, skip) {
  const testsFolds = planTestsOnlyFolds(subs, skip);
  const into = new Map();
  testsFolds.forEach((target, i) => { foldTargets.set(i, target); into.set(target, [...(into.get(target) || []), subs[i]]); });
  foldTargets.forEach((target, i) => {
    if (testsFolds.has(i)) return;
    let t = target;
    while (foldTargets.has(t) && t !== i) t = foldTargets.get(t);
    if (t === i) foldTargets.delete(i); else foldTargets.set(i, t);
  });
  return { testsFolds, into };
}

// A piece's declared files plus those of the tests pieces folded into it. A piece with no declared files of its own stays without any (undefined), as before.
function filesWithFolded(sub, folded) {
  const extra = (folded || []).flatMap((f) => (Array.isArray(f.files) ? f.files : []));
  return extra.length && sub && Array.isArray(sub.files) ? [...sub.files, ...extra] : (sub && sub.files);
}

// The verification-only predicate src/apply-adhoc-diff.js uses as its skip argument. A copy, so this module stays self-contained; the caller moves over in a later step.
const VERIFICATION_LEAD_RE = /^(run|confirm|verify|check|validate|ensure|audit|test)\b/i;
const CODE_CHANGE_VERB_RE = /\b(add|modify|change|fix|implement|create|write|remove|refactor|update|replace|wire|extract|rename|delete|insert|adjust|tighten|expand|introduce|migrate|split|merge|patch|restructure|drop|disable|enable)\b/i;
function isVerificationOnlyPiece(sub) {
  const title = String((sub && sub.title) || '').trim();
  if (!title) return false;
  return VERIFICATION_LEAD_RE.test(title) && !CODE_CHANGE_VERB_RE.test(title);
}

// Folds the tests-only pieces of a split into the code pieces they test. Never mutates its input: unchanged input comes back as the same array; otherwise returns fresh piece objects.
// `after` links are remapped past the dropped pieces; a link that pointed at a dropped tests piece follows it to the piece that absorbed it.
function foldDraftSplit(subs, skip = () => false) {
  const list = Array.isArray(subs) ? subs : [];
  const { testsFolds, into } = mergeTestsOnlyFolds(list, new Map(), skip);
  if (testsFolds.size === 0) return { pieces: subs, dropped: 0 };
  const newIndex = new Map();
  let count = 0;
  list.forEach((_, i) => { if (!testsFolds.has(i)) newIndex.set(i, count++); });
  const pieces = [];
  list.forEach((sub, i) => {
    if (testsFolds.has(i)) return;
    const piece = { ...sub };
    const folded = into.get(i) || [];
    if (folded.length) {
      piece.rawText = foldedText(sub.rawText, folded);
      if (Array.isArray(sub.files)) piece.files = filesWithFolded(sub, folded);
    }
    if (Number.isInteger(sub.after) && sub.after >= 0 && sub.after < list.length) {
      const remapped = testsFolds.has(sub.after) ? testsFolds.get(sub.after) : sub.after;
      if (remapped === i) delete piece.after; else piece.after = newIndex.get(remapped);
    }
    pieces.push(piece);
  });
  return { pieces, dropped: testsFolds.size };
}

module.exports = { isTestFile, isTestsOnlyProposal, pairedSource, namedSources, planTestsOnlyFolds, foldedText, mergeTestsOnlyFolds, filesWithFolded, foldDraftSplit, isVerificationOnlyPiece };
