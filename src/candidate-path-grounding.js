'use strict';

// Deterministic "Check 0" for the candidate-generator grounding checks -- arch_import,
// arch_discovery, deep_dive (concept-candidate-grounding-gate-3e9bec). Their implement
// pass emits a structured write-up with a `Files: a, b, c` line naming destination paths.
// When the model names a path that resolves NOWHERE in the target repo -- not even by
// fact-checker.js's basename walk -- that is not a judgment call and not stochastically
// unlucky: a blind redraft re-invents it (the plan pass proposes fresh search terms each
// attempt, but the model still fabricates the Files: line). Measured cost of discovering
// it the current way: 1 plan + 1 implement + 1 qwen2.5:3b grounding call + a 3-vote
// review round + up to MAX_LOCAL_REJECT_RETRIES blind redraft cycles, each re-fabricating,
// then a human.
//
// This parses ONLY the Files: line (never the Problem/Solution prose, which may mention a
// hypothetical path) and runs the real fs-backed checkFilePaths. The caller turns a
// non-empty `fabricated` list into an `ungrounded` verdict whose reason starts
// "fabricated file path(s): ..."; blocked-task-classifiers.js's `fabricated-file-path`
// classifier then makes that NON-retryable -- straight to needs-clarification, no retry
// budget burned.
//
// Narrow on purpose: only `exists === false` counts. A real file cited with a wrong or
// missing directory prefix (resolvedVia !== 'exact') is a citation nit the existing
// Check 1 / review already handle. A real-but-unsearched file (the "wrong adaptation
// site" case) is out of scope for v1 and stays a retryable `ungrounded` as today.

const fs = require('fs');
const path = require('path');
const { checkFilePaths, resolveAgainstRepoDetailed } = require('./fact-checker.js');
const { backtickIdentifiers } = require('./task-anchor-files.js');

// The `Files:` line of an AC-NNN / deep-dive write-up. Case-insensitive, tolerant of
// leading markdown (`- `, `> `, `**Files:**`). Returns the value string, or '' if absent.
function extractFilesLine(text) {
  const m = String(text || '').match(/^[\s>*_-]*files\s*:[\s*]*(.+?)[\s*]*$/im);
  return m ? m[1].trim() : '';
}

// ONE definition of "which real file does this Files: entry name?", shared by the discovery-time
// check (checkCitedPaths), the write-time normalization (normalizeFilesLine, used when a candidate is
// appended to a Docs/*_CANDIDATES.md) and the fulfillment-time fetch (sdk/lib/candidate-lifecycle.js).
// They used to disagree (2026-09-19, PropertyForager arch-review-ac-1): the check resolved an entry by
// exact path / configured code dir / unique basename, but the fetch read the EXACT repo-relative path
// only -- so `Files: SearchView.tsx` passed the check, then fetched nothing and the drafter saw no code;
// and an extension-less `Files: SearchView` was never checked at all (extractFilePaths only matches
// tokens with an extension), so it slipped through as vacuously fine.
//
// resolveCitedFile: exact / extraRoots prefix / unique basename (fact-checker's resolver), and for an
// extension-less entry also probes the common code extensions. Returns
// { claimedPath, exists, resolvedPath, resolvedVia, relPath, isFile }.
const PROBE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.py'];

function cleanEntry(raw) {
  return String(raw || '').trim().replace(/^[`'"]+|[`'"]+$/g, '').replace(/\s*\([^)]*\)\s*$/, '').trim();
}

// 2026-09-24 (arch-discovery-community-19 false positive): a plain `.split(',')` on the
// Files: line breaks a legitimate parenthetical annotation apart at the commas INSIDE it --
// `Files: budget-health module (functions: computeBudgetHealthy, estimateBudgetCeiling,
// usageTokenCount)` split into "budget-health module (functions: computeBudgetHealthy",
// " estimateBudgetCeiling", " usageTokenCount)". cleanEntry's own trailing-paren strip only
// catches a *complete* `(...)` group, so the two inner fragments survive as bare
// FILE_LIKE_ENTRY-shaped identifiers, get probed as file paths, fail to resolve (they're
// function names, not files), and the whole real, well-grounded finding gets blocked as
// "fabricated" -- confirmed live: estimateBudgetCeiling has existed in budget-monitor.js
// since 2026-08-17. Splits only on a comma OUTSIDE any parenthesized span, so the
// annotation stays intact as one entry for cleanEntry's existing whole-group strip to handle.
function splitFilesLineEntries(filesLine) {
  const out = [];
  let depth = 0;
  let start = 0;
  const s = String(filesLine || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

function resolveCitedFile(repoRoot, claimed, extraRoots = []) {
  const claimedPath = cleanEntry(claimed);
  const none = { claimedPath, exists: false, resolvedPath: null, resolvedVia: null, relPath: null, isFile: false };
  if (!claimedPath || !repoRoot) return none;
  let r = resolveAgainstRepoDetailed(repoRoot, claimedPath, extraRoots);
  if (!r.resolvedPath && !path.extname(claimedPath)) {
    for (const ext of PROBE_EXTENSIONS) {
      const probed = resolveAgainstRepoDetailed(repoRoot, claimedPath + ext, extraRoots);
      if (probed.resolvedPath) { r = { resolvedPath: probed.resolvedPath, resolvedVia: probed.resolvedVia === 'exact' ? 'extension' : probed.resolvedVia }; break; }
    }
  }
  if (!r.resolvedPath) return none;
  let isFile = false;
  try { isFile = fs.statSync(r.resolvedPath).isFile(); } catch { /* raced away -- treated as not a file */ }
  const relPath = path.relative(repoRoot, r.resolvedPath).split(path.sep).join('/');
  return { claimedPath, exists: true, resolvedPath: r.resolvedPath, resolvedVia: r.resolvedVia, relPath, isFile };
}

// An extension-less Files: entry worth checking: identifier- or slash-path-shaped. Prose ("the search
// component"), globs ("src/*") and dotfiles are skipped so they can't become false "fabricated" blocks.
const FILE_LIKE_ENTRY = /^[A-Za-z_][\w.-]*(?:\/[\w.-]+)*$/;

// 2026-09-21 (PF arch-discovery-community-5): the working tree is MUTABLE. The shared checkout sat on a stale `agent/triage-queue` branch (no
// dealCsv.ts) while a draft ran, so three real files read as "fabricated", the block was made non-retryable, and a valid task died. A path is
// only invented if it is missing from the working tree AND from origin/<main> (git's object database, immune to whatever branch the checkout
// happens to be on). Returns the repo-relative path it resolves to at that ref, or null. Never throws; an unreadable ref reads as "not found",
// which leaves the working-tree verdict in force. Kill switch: AGENT_MANAGER_CANDIDATE_GROUNDING_MAIN_REF=false.
function mainRefEnabled() { return process.env.AGENT_MANAGER_CANDIDATE_GROUNDING_MAIN_REF !== 'false'; }
function resolveCitedFileAtMain(repoRoot, claimed, extraRoots = [], mainBranch = null) {
  const claimedPath = cleanEntry(claimed);
  if (!claimedPath || !repoRoot || !mainRefEnabled()) return null;
  try {
    const { resolveAtRef } = require('./stacked-grounding.js');
    const branch = mainBranch || require('./git-runner.js').detectDefaultBranch(repoRoot);
    const tries = path.extname(claimedPath) ? [claimedPath] : PROBE_EXTENSIONS.map((e) => claimedPath + e);
    for (const t of tries) {
      const hit = resolveAtRef(repoRoot, branch, t, extraRoots);
      if (hit) return hit;
    }
  } catch { /* fall through: not found */ }
  return null;
}

// (filesLine, repoRoot, extraRoots) -> { fabricated: [{claimedPath, exists, ...}], checked: [...] }
// extraRoots is fact-checker.js's own param shape: repoRoot-relative code dirs
// (getConfig().grepAllowedDirs) so `Files: local-client.js` still resolves to
// `src/local-client.js` and is NOT flagged.
const NO_SUPPORTING_FILE = 'NO_SUPPORTING_FILE';
const CREATE_LABEL = /^create\s+(\S.*)$/i;

// kind: 'sentinel' (NO_SUPPORTING_FILE), 'create' (`create <path>`: a file the change will add, so it is
// never "fabricated"), or 'path' (an existing-file citation, checked as before).
function classifyFilesLineEntry(raw) {
  const entry = cleanEntry(raw);
  if (entry === NO_SUPPORTING_FILE) return { kind: 'sentinel' };
  const m = CREATE_LABEL.exec(entry);
  if (m) return { kind: 'create', path: cleanEntry(m[1]) };
  return { kind: 'path', entry };
}

function checkCitedPaths(filesLine, repoRoot, extraRoots = [], { mainBranch = null } = {}) {
  if (!filesLine || !repoRoot) return { fabricated: [], checked: [] };
  const created = [];
  {
    const parts = splitFilesLineEntries(filesLine);
    const classes = parts.map(classifyFilesLineEntry);
    if (classes.some((c) => c.kind !== 'path')) {
      for (const c of classes) if (c.kind === 'create' && c.path) created.push(c.path);
      filesLine = parts.filter((_, i) => classes[i].kind === 'path').join(',');
      if (!filesLine.trim()) return { fabricated: [], checked: [], created };
    }
  }
  const checked = checkFilePaths(filesLine, repoRoot, extraRoots);
  // Extension-less entries (see resolveCitedFile's header): the regex above never sees them.
  const seen = new Set(checked.map((r) => r.claimedPath));
  for (const raw of splitFilesLineEntries(filesLine)) {
    const entry = cleanEntry(raw);
    if (!entry || path.extname(entry) || !FILE_LIKE_ENTRY.test(entry) || seen.has(entry)) continue;
    seen.add(entry);
    const r = resolveCitedFile(repoRoot, entry, extraRoots);
    checked.push({ claimedPath: entry, exists: r.exists, resolvedPath: r.resolvedPath, resolvedVia: r.resolvedVia });
  }
  // Rescue: a working-tree miss that exists at origin/<main> is not invented (see resolveCitedFileAtMain).
  for (const r of checked) {
    if (r.exists !== false) continue;
    const hit = resolveCitedFileAtMain(repoRoot, r.claimedPath, extraRoots, mainBranch);
    if (hit) { r.exists = true; r.resolvedPath = path.join(repoRoot, hit); r.resolvedVia = 'origin-main'; }
  }
  const fabricated = checked.filter((r) => r.exists === false);
  return created.length ? { fabricated, checked, created } : { fabricated, checked };
}

const REGROUND_MAX_CANDIDATES = 40;
const IGNORED_TOKENS = new Set(['js', 'ts', 'md', 'json', 'src', 'tsx', 'jsx', 'mjs', 'cjs', 'py']);

function pathTokens(p) {
  return String(p || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s/._-]+/)
    .map((t) => t.toLowerCase())
    .filter((t) => t.length >= 3 && !IGNORED_TOKENS.has(t));
}

function rankCandidatesByMissingTokens(candidates, missingPaths) {
  const tokens = new Set();
  for (const m of missingPaths) for (const t of pathTokens(m)) tokens.add(t);
  return candidates
    .map((c, i) => {
      const p = typeof c === 'string' ? c : (c && c.path) || '';
      const lower = p.toLowerCase();
      let score = 0;
      for (const t of tokens) if (lower.includes(t)) score++;
      return { p, score, i };
    })
    .filter((x) => x.p)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((x) => x.p);
}

// Keyword candidate lister: repo-relative tracked files whose path contains a keyword (3+ chars) from rawText.
// Read-only (git ls-files). Returns [] outside a git repo or when nothing matches. Deduplicated.
function listGroundingCandidates(repoRoot, rawText) {
  if (!repoRoot) return [];
  const words = [...new Set(String(rawText || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3))];
  if (!words.length) return [];
  let files;
  try {
    const { execFileSync } = require('child_process');
    const raw = execFileSync('git', ['-C', repoRoot, 'ls-files', '-z'], { encoding: 'utf8', timeout: 15000, maxBuffer: 256 * 1024 * 1024 });
    files = raw.split('\u0000').filter(Boolean);
  } catch {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const f of files) {
    if (seen.has(f)) continue;
    const lower = f.toLowerCase();
    if (!words.some((w) => lower.includes(w))) continue;
    const r = resolveCitedFile(repoRoot, f);
    if (!r.exists || !r.isFile || r.relPath !== f) continue;
    seen.add(f);
    out.push(f);
  }
  return out;
}

// Exactly one model call through local-client.js callOnce(). Only the prompt is passed: no context size,
// keep-alive or model. Returns the trimmed reply, or null on an empty reply or any thrown error. No retry.
async function regroundWithLocalModel(fabricatedPaths, context) {
  try {
    const missing = (Array.isArray(fabricatedPaths) ? fabricatedPaths : []).map(String).filter(Boolean);
    if (!missing.length) return null;
    const ctx = context || {};
    const draft = String(ctx.draft || '');
    const found = listGroundingCandidates(ctx.repoRoot, missing.join(' ')).slice(0, REGROUND_MAX_CANDIDATES);
    const prompt = [
      'Your draft cited file paths that do NOT exist in the repository:',
      ...missing.map((m) => `- ${m}`),
      '',
      'Real files that may be relevant:',
      ...(found.length ? found.map((c) => `- ${c}`) : ['- (none found)']),
      '',
      'Draft:',
      draft,
      '',
      `Reply with ONLY a corrected line of the form 'Files: a, b'. Use real paths from the list, 'create <path>' for a file the change will add, or ${NO_SUPPORTING_FILE} if nothing fits.`,
    ].join('\n');
    const { callOnce } = require('./local-client.js');
    const out = await callOnce({ prompt });
    const text = typeof out === 'string' ? out : ((out && (out.text || out.content || out.response)) || '');
    return String(text).trim() || null;
  } catch {
    return null;
  }
}

// One re-ground attempt: ask the model (via the injected callModel) to fix a Files: line that cited
// missing paths. Returns the revised Files: value, or null on any failure. Exactly one model call.
async function regroundOnce(arg, context) {
  if (Array.isArray(arg)) return regroundWithLocalModel(arg, context);
  return regroundWithCallModel(arg);
}

async function regroundWithCallModel({ draft, missingPaths, repoRoot, candidates, callModel } = {}) {
  try {
    if (typeof callModel !== 'function') return null;
    const missing = (missingPaths || []).map(String).filter(Boolean);
    let list = candidates;
    if (!Array.isArray(list)) {
      list = [];
      try {
        const got = listGroundingCandidates(repoRoot, missing.join(' '));
        if (Array.isArray(got)) list = got;
      } catch { /* module absent or failed: proceed with no candidates */ }
    }
    const ranked = rankCandidatesByMissingTokens(list, missing).slice(0, REGROUND_MAX_CANDIDATES);
    const prompt = [
      'Your draft cited file paths that do NOT exist in the repository:',
      ...missing.map((m) => `- ${m}`),
      '',
      'Real files that may be relevant (most relevant first):',
      ...(ranked.length ? ranked.map((c) => `- ${c}`) : ['- (none found)']),
      '',
      'Draft:',
      String(draft || ''),
      '',
      `Reply with ONLY a corrected line of the form "Files: a, b". Use real paths from the list, "create <path>" for a file the change will add, or ${NO_SUPPORTING_FILE} if nothing fits.`,
    ].join('\n');
    const out = await callModel(prompt);
    const line = extractFilesLine(typeof out === 'string' ? out : '');
    return line || null;
  } catch {
    return null;
  }
}

// Inverse of formatFabricatedReason: the paths a "fabricated file path(s): a, b -- not present anywhere in the target repo" reason names,
// matched against that exact producer (never a looser pattern, so it can't fire on another gate's wording). [] when it isn't one.
const FABRICATED_REASON_RE = /fabricated file path\(s\):\s*(.+?)\s*--\s*not present anywhere in the target repo/i;
function parseFabricatedPaths(text) {
  const m = FABRICATED_REASON_RE.exec(String(text || ''));
  return m ? m[1].split(',').map((x) => x.trim()).filter(Boolean) : [];
}

// Rewrites each Files: entry that resolves to a real FILE by anything other than its exact
// repo-relative path (bare basename, missing extension, code-dir prefix) to that repo-relative path, so
// the candidate a human and the fulfillment fetch both read names the real file. Entries that already
// are exact, or resolve to nothing, are left byte-for-byte as written.
function normalizeFilesLine(filesLine, repoRoot, extraRoots = []) {
  if (!filesLine || !repoRoot) return filesLine;
  return String(filesLine).split(',').map((raw) => {
    const r = resolveCitedFile(repoRoot, raw, extraRoots);
    const exact = cleanEntry(raw).replace(/\\/g, '/').replace(/^\.?\//, '');
    return (r.exists && r.isFile && r.relPath && r.relPath !== exact) ? r.relPath : raw.trim();
  }).join(', ');
}

function formatFabricatedReason(fabricated) {
  const paths = fabricated.map((f) => f.claimedPath);
  return `fabricated file path(s): ${paths.join(', ')} -- not present anywhere in the target repo. `
    + 'A redraft cannot make an invented path real; re-file with an accurate citation, or archive if nothing applies.';
}

// 2026-09-17 (needs-clarification bd-1788994211702, "fact-check content verification --
// function/symbol-name grep"): Check 0 above only ever verified the `Files:` line's
// PATHS. A candidate whose Problem/Solution prose cites a specific backtick-quoted
// symbol -- "`resolveDisposition` never checks `task.reviewDisposition`" -- that does not
// actually exist anywhere in the cited (real, existing) file is exactly the same class of
// fabrication as an invented path: not a judgment call, not stochastically unlucky, and a
// blind redraft re-invents the same citation because the plan pass hands back the same
// file content each attempt.
//
// Deliberately grep-based, not an LLM call: fact-checker.js's own existing Check 1
// (candidate-path-grounding's sibling qwen2.5:3b semantic pass) already catches this
// class of mistake sometimes, but stays retryable (blocked-task-classifiers.test.js:
// "a Check-1 fabricated-symbol block stays retryable") because it's a model judgment call
// that can itself be wrong. A literal substring grep against the file the candidate ITSELF
// cited is not a judgment call -- the symbol is either textually present or it isn't.
//
// Only runs against files Check 0 already confirmed EXIST (checkedPaths' exists===true
// entries) -- a symbol cited against a fabricated path is already caught, more
// informatively, by Check 0; piling a second verdict on the same root cause adds nothing.
//
// Create-mode exemption: a candidate proposing to ADD a new symbol legitimately names one
// that doesn't exist yet ("add a `validateSymbolCitation` helper to fact-checker.js").
// CREATE_MODE_VERBS looks for a creation verb in the ~60 chars immediately before the
// backtick mention -- deliberately narrow/local (not a full-document flag) so a create-mode
// verb earlier in an unrelated sentence can't blanket-exempt a later, genuinely fabricated
// "already exists" claim elsewhere in the same write-up.
const CREATE_MODE_VERBS = /\b(?:add|adds|adding|new|create|creates|creating|introduce|introduces|introducing|define|defines|defining|rename(?:d|s)?\s+(?:it\s+)?to|extract(?:ed|s)?\s+into)\s+(?:an?\s+|the\s+)?(?:new\s+)?[^`]{0,40}$/i;

// Backtick-quoted tokens that are common code-prose vocabulary, never a claim that a
// specific symbol already exists in the cited file -- grepping for these would just be
// noise (every file contains "return" or "this").
const SYMBOL_STOPWORDS = new Set([
  'true', 'false', 'null', 'undefined', 'this', 'return', 'function', 'const', 'let', 'var',
  'if', 'else', 'for', 'while', 'class', 'async', 'await', 'require', 'module', 'exports',
  'new', 'delete', 'typeof', 'instanceof', 'catch', 'try', 'throw',
]);

// A backtick-quoted filename ("`core.ts` parses the body") is a path citation, not a symbol
// claim: a source file never contains its own name, so grepping the cited file's CONTENT for
// it always "fails". Real path fabrication is Check 0's job (the Files: line), not this one's.
// Confirmed live 2026-09-19: 7 of the 11 "fabricated symbols" that blocked all of
// PropertyForager's first arch_discovery drafts were filenames (`App.tsx`, `SearchView.tsx`...).
const FILENAME_TOKEN = /^[\w./-]+\.(?:[cm]?[jt]sx?|py|json|md|s?css|html|sh|ps1|ya?ml|toml)$/i;

// A candidate's `Solution:` and `Benefits:` sections describe the PROPOSED state (Benefits also
// names hypothetical additions: "e.g. a `totalPages` counter"), so they legitimately name symbols
// that do not exist yet. Solution: section PROPOSES change, so it legitimately names symbols that do
// not exist yet ("Export a single `LEGAL_DOCS` array", "Extract a `resetResults()` helper",
// "expose it as `ApiError.rawBody`"). CREATE_MODE_VERBS only recognizes a handful of verbs
// within ~60 chars, so proposals phrased any other way were flagged as fabrication -- the
// other 4 of those 11 flags. Claims about EXISTING code live in Problem:, which stays checked.
// Blanked per entry (a write-up may hold several AC-NNN blocks), from the `Solution:` header
// up to the next section header, next `###` entry, or end of text.
const SOLUTION_SECTION = /^[\s>*_-]*(?:solution|benefits)\s*:[\s\S]*?(?=^[\s>*_-]*(?:problem|files|strength)\s*:|^#{2,}\s|(?![\s\S]))/gim;

function stripSolutionSections(text) {
  return String(text || '').replace(SOLUTION_SECTION, '');
}

function isCreateModeMention(text, matchIndex) {
  const before = text.slice(Math.max(0, matchIndex - 60), matchIndex);
  return CREATE_MODE_VERBS.test(before);
}

// (text, checkedPaths, repoRoot) -> { fabricated: [{name}], checked: [names] }
// checkedPaths is checkCitedPaths' own `checked` array (or fact-checker.js's
// checkFilePaths shape directly) -- {claimedPath, exists, resolvedPath}[].
function checkCitedSymbols(text, checkedPaths) {
  const existingFiles = (checkedPaths || []).filter((f) => f && f.exists && f.resolvedPath);
  if (!existingFiles.length) return { fabricated: [], checked: [] };

  let fileContents;
  try {
    fileContents = existingFiles.map((f) => fs.readFileSync(f.resolvedPath, 'utf8'));
  } catch {
    return { fabricated: [], checked: [] }; // advisory -- unreadable file, skip
  }

  const raw = stripSolutionSections(text);
  const names = backtickIdentifiers(raw).filter(
    (name) => name.length >= 3 && !SYMBOL_STOPWORDS.has(name.toLowerCase()) && !FILENAME_TOKEN.test(name),
  );
  const checked = [];
  const fabricated = [];
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const mentionMatch = raw.match(new RegExp('`' + escaped + '\\(?\\)?`'));
    if (mentionMatch && isCreateModeMention(raw, mentionMatch.index)) continue;
    checked.push(name);
    const foundSomewhere = fileContents.some((content) => content.includes(name));
    if (!foundSomewhere) fabricated.push({ name });
  }
  return { fabricated, checked };
}

// A write-up can hold several `### AC-NNN` entries, each with its OWN `Files:` line, but
// extractFilesLine() returns only the first. Checking every entry's symbols against just the
// first entry's files flags a real symbol from a later entry's file as fabricated (confirmed
// live 2026-09-19: AC-003's `goToClientLogin`/`authMode`, real in App.tsx, were checked
// against AC-001's AppFooter/Login/legalContent and blocked the whole draft). Splits on `###`
// headers; text without one is a single entry, i.e. the previous behavior.
function splitCandidateEntries(text) {
  const raw = String(text || '');
  const parts = raw.split(/^(?=###\s)/m).filter((p) => p.trim());
  return parts.length > 1 ? parts : [raw];
}

// (text, repoRoot, extraRoots) -> { fabricated: [{name}] } -- checkCitedSymbols run once per
// entry against that entry's own resolved Files: line, names de-duplicated across entries.
function checkCitedSymbolsPerEntry(text, repoRoot, extraRoots = []) {
  const fabricated = [];
  const seen = new Set();
  for (const entry of splitCandidateEntries(text)) {
    const { checked } = checkCitedPaths(extractFilesLine(entry), repoRoot, extraRoots);
    for (const f of checkCitedSymbols(entry, checked).fabricated) {
      if (!seen.has(f.name)) { seen.add(f.name); fabricated.push(f); }
    }
  }
  return { fabricated };
}

function formatFabricatedSymbolsReason(fabricated) {
  const names = fabricated.map((f) => '`' + f.name + '`');
  return `fabricated symbol citation(s): ${names.join(', ')} -- not found anywhere in the cited file(s). `
    + 'A redraft cannot make an invented symbol real; re-file with an accurate citation, or archive if nothing applies.';
}

// The symbol check is a literal-text heuristic: it cannot tell "cites code that does not exist"
// from "names a symbol the draft proposes", or a symbol living in a different real file. It was
// a hard, non-retryable block; four separate false-positive classes in one day (filenames,
// Solution:/Benefits: prose, multi-entry drafts) blocked every first arch_discovery draft for
// PropertyForager, so it now WARNS by default: the finding rides to the review votes as
// advisory context (task.groundingWarnings) instead of ending the draft. Path fabrication
// (Check 0) stays a hard block. AGENT_MANAGER_SYMBOL_CHECK_BLOCKING=true restores the block.
function symbolCheckBlocks() {
  return process.env.AGENT_MANAGER_SYMBOL_CHECK_BLOCKING === 'true';
}

function formatSymbolWarnings(fabricated) {
  const names = (fabricated || []).map((f) => '`' + f.name + '`');
  if (!names.length) return [];
  return [`symbol(s) ${names.join(', ')} not found by literal text search in the file(s) this candidate cites`];
}

// --- context files named in a candidate's prose (brain dump bd-1791177888894, 2026-10-05) ---------------------------------------------------------
// The `Files:` line is the edit target list, but a change often needs another module in view to be drafted correctly: TaxHarvest arch-review-ac-47 ("replace the STATUS_*
// destructuring with `const { STATUS } = require('./agent-task-statuses')`") was shown only agent-task-db-v2.js, came back as an empty edit array ("I cannot inspect the
// agent-task-statuses module") and, on the retry, guessed uppercase keys that the module does not have. The old derivation only recognised paths starting src/ python/ scripts/
// or lib/, so TaxHarvest paths and relative module specifiers were never fetched. Returns the repo-relative files the prose names, in this order: (a) the old src|python|scripts|lib
// paths, (b) relative require/import specifiers resolved EXACTLY against each declared file's directory (never by basename: `./index` must not pick an arbitrary index.js),
// (c) any other path with a directory prefix. Each must exist as a regular file inside repoRoot, must not be a declared file, a test/fixture/vendor/build file, and at most `max`
// are returned. Never throws; a miss is skipped silently (prose may name hypothetical or other-repo paths).
const CONTEXT_PREFIX_RE = /(?<![\w/.-])((?:src|python|scripts|lib)\/[\w./-]+\.(?:js|ts|py|mjs|cjs))\b/g;
const CONTEXT_SPECIFIER_RE = /(?:\brequire\(\s*|\bfrom\s+|\bimport\(\s*)['"`](\.{1,2}\/[^'"`\s)]+)['"`]/g;
const CONTEXT_PATH_RE = /(?<![\w/.-])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:jsx?|tsx?|py|mjs|cjs))(?![\w/-])/g;
const CONTEXT_SKIP_RE = /(?:^|\/)(?:node_modules|dist|build|coverage|\.git|fixtures?|__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]*\.py$|_test\.py$|\.min\.[cm]?js$|\.d\.ts$/;
const SPECIFIER_INDEX_FILES = PROBE_EXTENSIONS.map((e) => `/index${e}`);

function citedContextFiles({ section, declaredFiles = [], repoRoot, max = 3 } = {}) {
  const out = [];
  try {
    if (!section || !repoRoot || !(max > 0)) return out;
    const root = path.resolve(repoRoot);
    const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const declared = (Array.isArray(declaredFiles) ? declaredFiles : []).filter((f) => typeof f === 'string' && f).map(norm);
    const isRegular = (abs) => { try { return fs.statSync(abs).isFile(); } catch { return false; } };
    const within = (abs) => abs.startsWith(root + path.sep);
    const text = String(section);
    const add = (rel) => {
      const r = norm(rel);
      if (out.length >= max || !r || declared.includes(r) || out.includes(r) || CONTEXT_SKIP_RE.test(r)) return;
      const abs = path.resolve(root, r);
      if (within(abs) && isRegular(abs)) out.push(r);
    };
    for (const m of text.matchAll(CONTEXT_PREFIX_RE)) add(m[1]);
    for (const m of text.matchAll(CONTEXT_SPECIFIER_RE)) {
      const spec = m[1];
      for (const d of declared) {
        const base = path.posix.normalize(path.posix.join(path.posix.dirname(d), spec));
        const hit = [base, ...PROBE_EXTENSIONS.map((e) => base + e), ...SPECIFIER_INDEX_FILES.map((e) => base + e)].find((c) => {
          const abs = path.resolve(root, c);
          return within(abs) && isRegular(abs);
        });
        if (hit) { add(hit); break; }
      }
    }
    for (const m of text.matchAll(CONTEXT_PATH_RE)) {
      if (out.length >= max) break;
      const r = resolveCitedFile(root, m[1]);
      if (r.exists && r.isFile && r.resolvedVia === 'exact' && r.relPath) add(r.relPath);
    }
  } catch { /* advisory: no context beats a crash */ }
  return out;
}

module.exports = {
  NO_SUPPORTING_FILE,
  classifyFilesLineEntry,
  regroundOnce,
  listGroundingCandidates,
  citedContextFiles,
  resolveCitedFile,
  resolveCitedFileAtMain,
  parseFabricatedPaths,
  normalizeFilesLine,
  symbolCheckBlocks,
  formatSymbolWarnings,
  extractFilesLine,
  splitFilesLineEntries,
  checkCitedPaths,
  formatFabricatedReason,
  checkCitedSymbols,
  splitCandidateEntries,
  checkCitedSymbolsPerEntry,
  formatFabricatedSymbolsReason,
};
