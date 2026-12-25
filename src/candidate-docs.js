'use strict';

// AC-NNN candidate-doc primitives: parse an implement-pass response into candidate
// objects, derive the next free AC id, and append candidates to a `Docs/*_CANDIDATES.md`
// doc. Extracted from apply-group-a.js (2026-08-27) so both core and the out-of-tree
// hygiene plugin (agent-manager-hygiene) can share ONE copy of this format -- arch_review /
// arch_import / the observability|performance|function-length _fix sources all read and
// write it, and core backlog_decomposition still appends to it too. apply-group-a.js
// re-exports every name here for back-compat, so existing `require('./apply-group-a.js')`
// call sites (arch-discovery-structcheck.js, adhoc-harness-draft.js, task-sources.js) are
// unchanged.
//
// Dependency-light on purpose: fs, path, ./atomic-write.js only -- nothing that would make
// this a core-only module.

const fs = require('fs');
const path = require('path');
const { writeAtomicSync } = require('./atomic-write.js');

// Parses arch_discovery's AND arch_import's implement-pass output (see prompts.js's
// archDiscoveryImplementPrompt / archImportImplementPrompt for the exact
// "### AC-NNN · Title" format both must match) into candidate objects, one per "### AC-"
// heading. arch_import's blocks additionally carry a "Source:" line (provenance back to
// the external project + deep_dive item this was promoted from) -- optional here since
// arch_discovery's own candidates never have one; harmless to look for either way, same
// as Strength:/Files: already being optional-with-fallback below. Deliberately does NOT
// trust the AC-NNN number the local model picked -- applyArchDiscoveryCandidates re-derives it
// below instead (see that function's comment).
//
// Lenient on the AC-NNN/title separator specifically: replaying the two real
// arch_discovery tasks that failed apply live (2026-07-21) showed the local model reliably drops
// the "·" the prompt asks for ("### AC-042 Extract Git..." with a plain space, not
// "### AC-042 · Extract Git...") -- a strict match here would have silently produced ZERO
// candidates from real-world output, not an error, which is worse (looks like a clean "no
// friction found" run instead of a parse failure). Accepting a few common separators (or
// none) on READ, while still always WRITING the canonical "· " format below, keeps
// nextArchReviewTask()'s own strict reader (task-sources.js) untouched and correct --
// normalize inconsistency at this one boundary instead of loosening every downstream
// consumer to match the local model's inconsistency.
// A response that's just a JSON-style empty-string LITERAL (`""` or `''`, two characters)
// is the local model representing "intentionally nothing" the same way `""` reads in code -- not
// gibberish, not a malformed candidate. Confirmed live 2026-07-21: 4 of 6 arch_import
// "structural check failed" blocks were exactly this, the model correctly following the
// implement prompt's "output the empty string and nothing else" instruction, just typing
// out the literal representation instead of a truly empty string. `.trim()` alone doesn't
// catch this (quote characters aren't whitespace) -- exported so
// arch-discovery-structcheck.js's own emptiness check uses the identical rule, not a
// second copy that could drift.
function isEffectivelyEmptyResponse(text) {
  const t = (text || '').trim();
  return t === '' || t === '""' || t === "''";
}

function parseArchDiscoveryCandidates(implementResponse) {
  const text = (implementResponse || '').trim();
  if (isEffectivelyEmptyResponse(text)) return [];
  const blocks = text.split(/(?=^#{1,6}\s*AC-\d+)/m).map((b) => b.trim()).filter(Boolean);
  return blocks
    .map((block) => {
      const headingLine = block.split('\n')[0];
      const titleMatch = headingLine.match(/AC-\d+\s*(?:[·:—-]\s*)?(.+)/);
      if (!titleMatch) return null;
      const strengthMatch = block.match(/^Strength:\s*(.+)$/m);
      const sourceMatch = block.match(/^Source:\s*(.+)$/m);
      const filesMatch = block.match(/^Files:\s*(.+)$/m);
      const splitDepthMatch = block.match(/^Split-Depth:\s*(\d+)\s*$/m);
      // Placeholder written by apply-task.js's applyCandidateSplit -- local-only index
      // into THIS split batch, resolved to a real Depends-On: AC-NNN line by
      // applyArchDiscoveryCandidates below once ids are actually assigned (see
      // prompts.js's candidateSplitInstructions for the incident this fixes). Never
      // present on a hand-authored or non-split candidate.
      const dependsOnIndexMatch = block.match(/^Depends-On-Index:\s*(\d+)\s*$/m);
      // Body is everything after the LAST metadata line present (Depends-On-Index:, else
      // Files:, else Source:, else the heading) -- the Problem/Solution/Benefits
      // paragraphs, kept verbatim. Depends-On-Index always comes after Files: in
      // apply-task.js's own field order, so it must be preferred first here or its own
      // line leaks into the body text.
      const bodyAnchor = dependsOnIndexMatch ? dependsOnIndexMatch[0] : filesMatch ? filesMatch[0] : sourceMatch ? sourceMatch[0] : headingLine;
      const anchorIdx = block.indexOf(bodyAnchor);
      const body = block.slice(anchorIdx + bodyAnchor.length).trim();
      return {
        headingId: ((headingLine.match(/AC-(\d+)/) || [])[1]) || null,
        title: titleMatch[1].trim(),
        strength: strengthMatch ? strengthMatch[1].trim() : 'Strong',
        source: sourceMatch ? sourceMatch[1].trim() : '',
        files: filesMatch ? filesMatch[1].trim() : '',
        splitDepth: splitDepthMatch ? Number(splitDepthMatch[1]) : 0,
        dependsOnIndex: dependsOnIndexMatch ? Number(dependsOnIndexMatch[1]) : null,
        body,
      };
    })
    .filter((c) => c && c.title && c.body);
}

// Retraction-note gate (2026-11-16, AC-60..62 incident): a block that merely RETRACTS an earlier
// candidate (title struck through or marked RETRACTED/Withdrawn, or a body whose first non-metadata
// line is a 'Status:' saying it is not a defect) is a model's own critique text leaking into the
// implement response, never a real finding. Returns the rule name that fires, or null. Prose that
// merely mentions 'retracted' later in the body is NOT a rule.
const RETRACTION_STATUS_RE = /^Status:\s*(withdrawn|retracted|no defect|not a defect|no action required)\b/i;
const CANDIDATE_METADATA_LINE_RE = /^(Strength|Depends-On-Index|Files|Source|Split-Depth|Symbol|Snippet):/i;
function retractionGateReason(c) {
  const title = String((c && c.title) || '').trim();
  if (title.startsWith('~~') || /\b(RETRACTED|Withdrawn)\b/.test(title)) return 'R1';
  const lines = String((c && c.body) || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const first = lines.find((l) => !CANDIDATE_METADATA_LINE_RE.test(l));
  if (first && RETRACTION_STATUS_RE.test(first)) return 'R2';
  return null;
}

function nextAvailableCandidateId(existingText) {
  let max = 0;
  for (const m of (existingText || '').matchAll(/AC-(\d+)/g)) {
    const n = parseInt(m[1], 10);
    if (n > max) max = n;
  }
  return max + 1;
}

// Appends one community's candidate write-up(s) to the project's architecture-candidates
// doc (AGENT_MANAGER_ARCH_CANDIDATES_PATH), which nextArchReviewTask() (task-sources.js)
// re-parses later looking for "### AC-NNN · Title" / "Strength: Strong" / "Files: ..." --
// these two functions' expectations of the format must stay in sync.
//
// Re-derives each candidate's AC-NNN id from the doc's own current max, instead of
// trusting the id the local model wrote in its markdown. archDiscoveryImplementPrompt only asks it
// to avoid colliding with IDs visible in its OWN plan-time context (one community's worth
// of "candidates already proposed for other communities"), which is a real, observed
// collision source, not hypothetical: two communities drafted around the same time, or a
// plan run before an earlier same-day candidate had actually landed in the doc yet. A
// collision here would silently corrupt arch_review's downstream `AC-\d+`-keyed dedup
// (two different candidates both claiming `arch-review-ac-042` -- the second is silently
// dropped as "already in queue"). Assigned sequentially against the text as it grows
// within this same call, so multiple candidates in one implementResponse never collide
// with each other either.
//
// `snippet` (2026-08-27, Grimmethy: "we should be looking for code content instead of
// the line itself" -- root-caused live via observability-fix-ac-26): the real code text a
// candidate is about is available and FRESH at review time (observability-review.js and
// its siblings already compute it as promptContext.snippet, to ground the genuine/
// false-positive judgment), but used to dead-end there -- only the model's own free-text
// Problem/Solution prose survived into the doc, and a model transcribing remembered code
// into prose routinely paraphrases it (confirmed: AC-26's quoted `catch (err) { return
// null; }` vs the real bare `catch {` / `return null;` on separate lines). Writing it here
// as its own deterministic field -- never touched by the model, a straight pass-through of
// what the scanner/reviewer actually read -- means windowFetchedFileContent
// (task-sources.js) gets a real, current anchor instead of reverse-engineering position
// from lossy prose. Optional: arch_review/arch_import_review's own candidates (hand-authored
// or drafted without a pre-existing scan finding) have no such snippet to pass.
// Write-time normalization of a candidate's Files: line (see candidate-path-grounding.js's
// resolveCitedFile header for the incident): an entry that names a real file by a bare basename or
// without its extension is rewritten to the repo-relative path, so what lands in the doc is what the
// fulfillment fetch can actually read. Fail-open: any config/resolution problem leaves the line as the
// model wrote it. Lazy requires keep this module dependency-light and cycle-free.
function normalizeCandidateFiles(filesLine) {
  if (!filesLine) return filesLine;
  try {
    const { normalizeFilesLine } = require('./candidate-path-grounding.js');
    const { repoRoot, grepAllowedDirs } = require('./config.js').getConfig();
    return normalizeFilesLine(filesLine, repoRoot, grepAllowedDirs || []);
  } catch {
    return filesLine;
  }
}

// Every doc view a duplicate could already live in: this working tree, the default branch, and each
// unmerged agent/* branch (candidates awaiting a human merge are invisible to the working tree).
// Fail-open: any error yields just what was read so far.
function dedupeDocViews(candidatesPath, workingTreeText) {
  const views = [{ ref: 'working-tree', text: workingTreeText }];
  try {
    const refs = require('./lib/candidate-doc-refs.js').readCandidateDocRefs(candidatesPath);
    if (refs.main) views.push({ ref: 'master', text: refs.main });
    for (const b of refs.branches) views.push({ ref: b.ref, text: b.text });
  } catch { /* git cannot answer -- working tree only */ }
  return views;
}

// Fence for a Snippet: block: one backtick longer than the longest backtick run in the snippet (CommonMark fenced-block
// rule), and never shorter than three. Pure.
function snippetFence(snippet) {
  let longest = 0;
  for (const m of String(snippet || '').matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return '`'.repeat(Math.max(3, longest + 1));
}

// The text one candidate occupies in a Docs/*_CANDIDATES.md doc, minus the leading blank-line separator. Pure: the
// caller allocates `id` and resolves `dependsOnId` (the id of an EARLIER candidate in the same batch, or null).
// Shared by applyArchDiscoveryCandidates and candidate-size-gate.js so the gate measures exactly what gets written.
function renderCandidateSection(c, id, { snippet = null, dependsOnId = null } = {}) {
  const lines = [`### ${id} · ${c.title}`, `Strength: ${c.strength}`];
  // Split-Depth: N -- a one-level pre-split marker; nextCandidateFulfillmentTask (SDK)
  // refuses to pre-split a candidate at depth >= 1 (hard recursion stop).
  if (c.splitDepth) lines.push(`Split-Depth: ${c.splitDepth}`);
  if (c.source) lines.push(`Source: ${c.source}`);
  if (c.files) lines.push(`Files: ${normalizeCandidateFiles(c.files)}`);
  if (c.symbol) lines.push(`Symbol: ${c.symbol}`);
  // dependsOnIndex -> a real Depends-On: AC-NNN line (2026-09-05, see
  // prompts.js's candidateSplitInstructions for the incident): only resolvable once ids are
  // actually being assigned in the same pass, so the caller passes the resolved id in. Only valid
  // within a single split batch -- parseCandidateSplit's own remapping guarantees the index
  // refers to an EARLIER candidate in THIS SAME call.
  if (dependsOnId) lines.push(`Depends-On: ${dependsOnId}`);
  // Fenced, not backtick-inline -- the real snippet is often multi-line and may itself
  // contain backticks (template literals are common in this codebase). The fence is sized by
  // snippetFence to be longer than the longest backtick run in the snippet, so a backtick run
  // inside the code can never close it early.
  if (snippet) {
    const fence = snippetFence(snippet);
    lines.push('Snippet:', fence, snippet, fence);
  }
  lines.push('', c.body);
  return lines.join('\n') + '\n';
}

// `symbol` (optional): see the comment at the top of the function body. `dedupe` (opt-in, default off): drop a candidate whose file + function (lib/candidate-dedupe.js) is already in
// the doc on any view above, or earlier in this same call. Left off for candidate splits (sibling
// candidates legitimately share Files:) and hand-authored docs. Kill switch: AGENT_MANAGER_CANDIDATE_DEDUPE=false.
// All candidates dropped -> nothing is written and { skipped, duplicateOf, reason } comes back; the reason contains
// "skipped" so task-disposition.js's NOOP_RE closes the task as a noop.
// `requireStrength` (2026-10-04): opt-in, default null = every candidate is accepted as before. A verdict-style source whose prompt
// only ever asks for a Strong block (dead-code triage: a FALSE POSITIVE / UNCERTAIN verdict must write NO block) passes 'Strong'
// so a block the model wrote anyway ("Strength: Not actionable (false positive)", deadcode-getparser) is not filed as a candidate.
// Exact trimmed match, because fulfillment (sdk/lib/candidate-lifecycle.js) acts only on exactly 'Strong'. Not enforced in
// parseArchDiscoveryCandidates: arch_import/arch_review legitimately file 'Worth exploring' and 'Speculative'.
function applyArchDiscoveryCandidates({ implementResponse, candidatesPath, docTitle = '# Architecture Review Candidates', snippet = null, dedupe = false, symbol = null, requireStrength = null }) {
  let candidates = parseArchDiscoveryCandidates(implementResponse);
  if (candidates.length === 0) {
    // zeroCandidates: structured flag so callers can detect "the parser produced nothing" without matching the reason text.
    return { skipped: true, zeroCandidates: true, reason: 'no candidates in implement response -- nothing to apply' };
  }
  // Retraction-note gate (see retractionGateReason): drop blocks that retract an earlier candidate before anything else sees them.
  const skippedByGate = [];
  candidates = candidates.filter((c) => {
    const rule = retractionGateReason(c);
    if (!rule) return true;
    skippedByGate.push({ id: c.headingId ? `AC-${c.headingId}` : null, title: String(c.title).slice(0, 80), rule, reason: `retraction-gate:${rule}` });
    return false;
  });
  if (candidates.length === 0) {
    return { skipped: true, reason: `skipped: ${skippedByGate.length} retraction note(s) rejected by retraction-gate -- nothing appended`, skippedByGate };
  }
  let droppedNonStrong = 0;
  if (typeof requireStrength === 'string' && requireStrength.trim()) {
    const required = requireStrength.trim();
    const kept = candidates.filter((c) => String(c.strength).trim() === required);
    droppedNonStrong = candidates.length - kept.length;
    if (kept.length === 0) {
      const found = [...new Set(candidates.map((c) => String(c.strength).trim()))].join(', ');
      return { skipped: true, reason: `skipped: ${droppedNonStrong} candidate(s) not Strength: ${required} (${found}) -- nothing appended` };
    }
    candidates = kept;
  }
  // `symbol` (2026-10-03): the function/identifier the SOURCE knows the candidate is about (e.g. function_length_review
  // reads it off its scanner finding), written as a deterministic `Symbol:` line and used as the dedupe key ahead of any
  // title parsing -- the model's title formatting (backticks or not) no longer decides whether a duplicate is caught.
  // Only applied to a single-candidate batch: with several candidates one symbol cannot be attributed to any one of them.
  if (symbol && candidates.length === 1) candidates[0].symbol = String(symbol).trim();

  let text = fs.existsSync(candidatesPath) ? fs.readFileSync(candidatesPath, 'utf8') : `${docTitle}\n`;

  let duplicatesSkipped = [];
  if (dedupe && process.env.AGENT_MANAGER_CANDIDATE_DEDUPE !== 'false') {
    try {
      const { findDuplicateCandidate, dedupeKey } = require('./lib/candidate-dedupe.js');
      const views = dedupeDocViews(candidatesPath, text);
      const seenKeys = new Set();
      candidates = candidates.filter((c) => {
        const dk = dedupeKey(c);
        const seenId = dk ? `${dk.kind}:${dk.key}` : null;
        const dup = findDuplicateCandidate(c, views) || (seenId && seenKeys.has(seenId) ? { duplicateOf: 'an earlier candidate in this batch', ref: 'this batch', matchedBy: dk.kind } : null);
        if (dup) { duplicatesSkipped.push(dup); return false; }
        if (seenId) seenKeys.add(seenId);
        return true;
      });
    } catch { duplicatesSkipped = []; /* fail-open: append as before */ }
    if (candidates.length === 0 && duplicatesSkipped.length > 0) {
      const first = duplicatesSkipped[0];
      const via = first.matchedBy === 'snippet' ? 'file+snippet line' : 'identifier';
      return {
        skipped: true,
        duplicateOf: first.duplicateOf,
        reason: `skipped: candidate already exists as ${first.duplicateOf} (${first.ref}) (matched by ${via}) -- not appended again`,
      };
    }
  }

  // The working-tree copy is only ONE branch's view of the doc. Ids already used on the default branch or
  // on any unmerged agent/* branch must be skipped too, or two branches each allocate "the next free id"
  // and collide (2026-09-19: an arch_review split reused AC-2/AC-3 that the unmerged triage-queue branch
  // -- since merged -- also used). See lib/candidate-doc-refs.js. 0 when git can't answer.
  const idFloor = require('./lib/candidate-doc-refs.js').highestIdAcrossRefs(candidatesPath);

  const candidateIds = [];
  candidates.forEach((c) => {
    const id = `AC-${Math.max(nextAvailableCandidateId(text), idFloor + 1)}`;
    const dependsOnId = Number.isInteger(c.dependsOnIndex) ? candidateIds[c.dependsOnIndex] : null;
    const section = renderCandidateSection(c, id, { snippet, dependsOnId });
    text += '\n' + section;
    candidateIds.push(id);
  });

  fs.mkdirSync(path.dirname(candidatesPath), { recursive: true });
  writeAtomicSync(candidatesPath, text);

  return { file: candidatesPath, candidateCount: candidates.length, candidateIds, ...(duplicatesSkipped.length ? { duplicatesSkipped: duplicatesSkipped.length } : {}), ...(droppedNonStrong ? { droppedNonStrong } : {}), ...(skippedByGate.length ? { skippedByGate } : {}) };
}

// Model-free grounding check: the `Snippet:` fence a candidate carries is the real code text the scanner read. A draft
// that claims to describe that code must contain it (whitespace-insensitive). Returns null when there is nothing to
// enforce or the snippet is present; otherwise { expected } so a caller can quote the missing text back (-612 class:
// the draft said `except Exception` / `FALLBACK` where the code had `except OSError` / `_fallback_cache_paths(...)`).
function snippetMismatch(candidate, draftText) {
  let snippet = candidate && typeof candidate.snippet === 'string' ? candidate.snippet : '';
  if (!snippet.trim() && candidate && typeof candidate.body === 'string') {
    const m = candidate.body.match(/^Snippet:\s*\n(`{3,})[^\n]*\n([\s\S]*?)\n\1(?!`)/m);
    if (m) snippet = m[2];
  }
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const want = norm(snippet);
  if (!want) return null;
  return norm(draftText).includes(want) ? null : { expected: snippet.trim() };
}

module.exports = {
  snippetMismatch,
  isEffectivelyEmptyResponse,
  parseArchDiscoveryCandidates,
  nextAvailableCandidateId,
  applyArchDiscoveryCandidates,
  renderCandidateSection,
};
