'use strict';

// Deterministic, non-LLM pre-filter that runs on a local-model draft before a Claude review
// pass spends any tokens on it. Per Docs/agents/local-delegation.md's own hard-won
// finding from the prior overnight run: "the file exists" is necessary but NOT
// sufficient -- a design once cited a real file and a real function name that were
// never actually connected (a different, similarly-named file made the real call).
// This checker therefore does two tiers, and is explicit that only the first is
// reliable on its own:
//   1. File-existence check (cheap, reliable) -- flags fabricated paths outright.
//   2. Best-effort claimed-relationship check ("`A` imports `B`" / "`A` calls `B`")
//      by grepping A's real content for B -- catches the SPECIFIC failure mode found
//      before, but is pattern-matching on prose, not a real import-graph parse. A
//      "relationship confirmed" result here is still corroborating evidence for
//      Claude's review pass, not a replacement for it.

const fs = require('fs');
const path = require('path');
const { lineRangeOf, extractChangedSpan, normalizeCode } = require('./lib/fact-checker-text-utils.js');
const { extractDomainRoot } = require('./lib/fact-checker-url-utils.js');
const { isArchivedDirName } = require('./lib/archived-dirs.js');
const { underNegatedHeading, isUnsafeSplitPath, normalizeSplitPath, splitPieceList } = require('./lib/fact-checker-paths.js');
const { isNamedServiceUrl } = require('./lib/fact-checker-urls.js');
const { resolveGrounding } = require('./grounding-resolver.js');
const { appendHistoryEvent } = require('./task-history.js');
const { allowedExitAliases } = require('./allowed-exit-aliases.js');

// (?!\s*:\s*\d) rejects a match where a ":NNN" line-number suffix follows, so
// "foo.js:310" is not silently truncated to the bare path "foo.js".
// (?!\() rejects a match immediately followed by "(": that is a method call, not a file --
// `res.json({ ok: true })`, `r.json()`, `resp.json()` in the code a draft quotes in its `find` text were read as a cited
// file "res.json" that does not exist and blocked the draft pre-critique. No whitespace is allowed before the paren, so
// prose like "see foo.js (the helper)" still matches.
const PATH_EXT_RE = /[A-Za-z0-9_.\-/\\]+\.(?:js|jsx|ts|tsx|rs|py|sh|json|md|csv)\b(?!\s*:\s*\d)(?!\()/g;
const RELATIONSHIP_RE = /`([^`]+)`\s+(?:imports?|calls?|reads?\s+from|uses?)\s+`?([A-Za-z0-9_.]+)`?/gi;

// A unified diff's header lines name a path with git's `a/` or `b/` prefix (`diff --git a/X b/X`, `--- a/X`, `+++ b/X`).
// Left as-is, the prefixed tokens `a/X` and `b/X` were checked as separate files and flagged missing-file even when X
// is a file the diff creates. Only those header lines are rewritten; ordinary prose like `a/real.js` is not touched.
function stripDiffHeaderPrefixes(text) {
  return String(text || '').split('\n').map((line) => {
    const header = /^diff --git a\/(\S+) b\/(\S+)(\s*)$/.exec(line);
    if (header) return `diff --git ${header[1]} ${header[2]}${header[3]}`;
    const side = /^(--- |\+\+\+ )[ab]\/(\S+)(\s*)$/.exec(line);
    if (side) return `${side[1]}${side[2]}${side[3]}`;
    return line;
  }).join('\n');
}

function extractFilePaths(text) {
  const matches = stripDiffHeaderPrefixes(text).match(PATH_EXT_RE) || [];
  return [...new Set(matches)];
}

// Paths a unified diff CREATES: a `diff --git a/X b/X` header followed (before the next header) by `new file mode`, or a `--- /dev/null` + `+++ b/X` pair
// (with or without a diff --git header). Modified, deleted (`deleted file mode` / `+++ /dev/null`) and renamed files are not create targets. Prose that merely
// mentions "new file mode" without a diff header yields nothing.
function extractDiffCreateTargets(text) {
  const targets = new Set();
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const header = lines[i].match(/^diff --git a\/(\S+) b\/(\S+)\s*$/);
    if (header) {
      for (let j = i + 1; j < Math.min(i + 6, lines.length); j += 1) {
        if (/^diff --git /.test(lines[j])) break;
        if (/^new file mode /.test(lines[j])) { targets.add(header[2]); break; }
      }
    }
    if (/^--- \/dev\/null\s*$/.test(lines[i]) && i + 1 < lines.length) {
      const plus = lines[i + 1].match(/^\+\+\+ b\/(\S+)\s*$/);
      if (plus) targets.add(plus[1]);
    }
  }
  return targets;
}

// Confirmed live 2026-08-20 (first real product_spec bootstrap run against a brand-new
// crm-plugin repo): a Group B `{"mode":"create", "file":"Docs/PRODUCT_SPEC.md", ...}`
// draft got auto-rejected in review because checkFilePaths flagged its OWN create target
// as a "missing file" -- which is exactly correct and expected for a create (the whole
// point is the file doesn't exist yet), not fabrication. extractFilePaths works on raw
// text with no notion of the draft's actual structure, so it can't tell "this path is
// claimed to already exist" (a real fabrication signal) apart from "this path is the
// thing about to be created" (the normal, common case for arch_review/arch_import/
// pipeline_self_audit/product_spec extracting or creating a new file, not just
// brain_dump_sort's secondBrainPath, which already had its own narrower carve-out in
// buildVerdictPrompt's wording alone -- a prompt-level carve-out doesn't stop the
// deterministic flag from being generated and handed to the model as "evidence toward
// fabrication" in the first place). Best-effort JSON parse; any failure (malformed JSON,
// not Group B shaped at all -- e.g. a brain_dump_sort/research prose draft) just means no
// targets get excluded, the exact same behavior as before this fix existed.
//
// 2026-08-31: `secondBrainPath` joins `mode:"create"` as a recognised write-target key.
// A brain_dump_sort / secondbrain draft is a single JSON object whose `secondBrainPath`
// names the note's DESTINATION in the vault -- created if new (the common case: filing
// something brand new), appended if it already exists. Either way it is the thing being
// WRITTEN, never a claim that a repo file already exists, so it is exactly the same
// "not fabrication evidence" category as a Group B create target. review-task.js already
// re-roots the check at the vault and carves this out in the reviewer PROMPT wording, but
// the deterministic `missing-file` flag was still being generated and handed to the
// reviewer model as JSON evidence -- confirmed live via the done-task backlog: 7 of 8
// brain_dump_sort tasks were rejected on the first review pass for exactly this, each
// costing an extra draft+review cycle.
//
// 2026-09-30: an adhoc implement draft is NOT that shape -- it is a summary plus a plain unified diff (`=== DIFF ===`), so JSON.parse always failed
// here (every review printed the warning) and a file the diff itself CREATES was listed exists:false with no isCreateTarget. The reviewer prompt then
// told the voters "exists:false WITHOUT isCreateTarget is evidence toward fabrication", and they rejected good drafts for "claiming a test file that does
// not exist" (brain dump #1647; HUB0068-02 was exhausted to a human this way). For non-JSON text the creation markers are read from the diff headers.
function extractCreateModeTargets(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return extractDiffCreateTargets(text);
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const targets = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.mode === 'create' && typeof item.file === 'string' && item.file.trim()) {
      targets.add(item.file.trim());
    }
    if (typeof item.secondBrainPath === 'string' && item.secondBrainPath.trim()) {
      targets.add(item.secondBrainPath.trim());
    }
  }
  return targets;
}

// A split (adhocResolution 'decompose', or a task carrying candidateSplitProposals) has no JSON create edit and no diff header, so the two extractors above find
// nothing and every file its sub-tasks will CREATE was reported as a missing, un-declared file. A path is a create target only under the accepted wordings
// below (owner decision 2026-12-23); every other mention keeps the missing-file flag.
const ACCEPTED_CREATE_WORD_RE = /^(?:a|an|the|new|small|helper|self-contained|test|file|module|[`'"*]+)$/;
const ACCEPTED_CREATE_TAIL_WORD_RE = /^(?:with|that|which|for|exporting|containing|holding)$/;

// -> 'create' when this mention of a path is an accepted create wording, else null (the path keeps its missing-file flag).
// Accepted: (a) a clause or list item starts with Create or Add (optionally after "then" or "Piece n:"), followed only by words from
// ACCEPTED_CREATE_WORD_RE, then the path as a whole token, then the end of the clause, punctuation, or an ACCEPTED_CREATE_TAIL_WORD_RE word;
// (b) "X (new)" or "X (new file)" with the bracket closing at once and nothing else in the clause before or after it.
// A bullet under a heading line ending in ":" that holds out of scope, not, never or don't is a negated block: its create wording stays flagged.
function classifySplitMention(text, idx, len) {
  if (underNegatedHeading(text, idx)) return null;
  let start = 0;
  for (let i = idx - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === '\n' || ch === ';' || ((ch === '.' || ch === '!' || ch === '?') && /\s/.test(text[i + 1] || ''))) { start = i + 1; break; }
  }
  // The path must be a whole token on its left ...
  if (idx > 0 && /[\w.\-/\\]/.test(text[idx - 1])) return null;
  const after = text.slice(idx + len);
  // ... and on its right (a longer path, or a possessive such as "X's", is a different token).
  if (/^[\w\-/\\]|^\.[\w\-/\\]/.test(after) || /^['\u2019]s\b/i.test(after)) return null;
  // The clause head before the path: a list bullet and a leading "then" or "Piece n:" are not part of the clause.
  const clause = text.slice(start, idx).replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').replace(/^\s*(?:then\s+|Piece\s+\d+:\s*)/i, '');
  const paren = /^\s*\(\s*new(?:\s+file)?\s*\)/i.exec(after);
  if (paren) {
    const rest = after.slice(paren[0].length);
    return clause.trim() === '' && /^\s*(?:$|[.;:!?\n])/.test(rest) ? 'create' : null;
  }
  const verb = /^(Create|Add)\b/.exec(clause);
  if (!verb) return null;
  const between = clause.slice(verb[0].length);
  if (verb[1] === 'Add' && !/\b(?:new|file|module)\b/.test(between)) return null;
  if (between && !/[\s`'"*]$/.test(between)) return null;
  const words = between.trim() === '' ? [] : between.trim().split(/\s+/);
  if (!words.every((w) => ACCEPTED_CREATE_WORD_RE.test(w))) return null;
  // Closing quote or * may sit between the path and the clause end; then end, punctuation, or an accepted tail word.
  if (/\b(?:already|exists|done)\b/i.test(after.split(/[.!?;\n]/)[0])) return null;
  const tail = after.replace(/^[`'"*]+/, '');
  if (/^\s*(?:$|[.,;:!)\n])/.test(tail)) return 'create';
  const tw = /^\s*([A-Za-z-]+)\b/.exec(tail);
  if (tw && ACCEPTED_CREATE_TAIL_WORD_RE.test(tw[1])) return 'create';
  return null;
}

// -> Set of repo-relative paths the split's pieces say they create. Empty for a non-split or 'implemented' task, or on malformed input. Pure: no model, no fs.
// A path is a create target only when every mention of it in the piece's text is an accepted create wording (no other mention of it in that text).
function extractSplitCreateTargets(task) {
  const targets = new Set();
  const earlierOther = new Set();
  try {
    for (const piece of splitPieceList(task)) {
      let text = '';
      let filesRaw = '';
      if (typeof piece === 'string') text = piece;
      else if (piece && typeof piece === 'object') {
        text = ['title', 'rawText', 'problem', 'fix', 'description', 'text'].map((k) => (typeof piece[k] === 'string' ? piece[k] : '')).filter(Boolean).join('\n');
        if (Array.isArray(piece.files)) filesRaw = piece.files.map(String).join('\n');
        else if (typeof piece.files === 'string') filesRaw = piece.files;
      }
      if (!text) continue;
      const votes = new Map();
      const vote = (p, kind) => {
        const key = normalizeSplitPath(p);
        const v = votes.get(key) || { create: 0, other: 0 };
        v[kind] += 1;
        votes.set(key, v);
      };
      // A mention in the piece's files list is not prose: it can only confirm a create, never block one.
      const scan = (src, needle, requireStandalone, isProse) => {
        let from = 0;
        while (needle) {
          const at = src.indexOf(needle, from);
          if (at < 0) break;
          from = at + needle.length;
          const before = at > 0 ? src[at - 1] : '';
          if (requireStandalone && /[\w.\-/\\]/.test(before)) continue;
          const kind = classifySplitMention(src, at, needle.length);
          if (kind) vote(needle, 'create');
          else if (isProse) vote(needle, 'other');
        }
      };
      for (const p of extractFilePaths(text)) scan(text, p, false, true);
      // A files list never lifts a path to a create target: only the prose wording counts.
      for (const [p, v] of votes) {
        if (v.create > 0 && v.other === 0 && !earlierOther.has(p) && !isUnsafeSplitPath(p)) targets.add(p);
      }
      for (const [p, v] of votes) {
        if (v.other > 0) earlierOther.add(p);
      }
    }
  } catch (err) {
    console.error(`[fact-checker] extractSplitCreateTargets failed: ${err.message}`);
    return new Set();
  }
  return targets;
}

// Same skip-list unused-export-scan.js already uses for its own directory walk --
// deliberately not walking into these regardless of repo size.
// '.claude' skipped too -- confirmed live 2026-07-21: a stray leftover git worktree at
// .claude/worktrees/<name>/ (not created by this fix, pre-existing debris) contains
// duplicate copies of real source files, which otherwise makes an unambiguous match
// falsely look ambiguous (2 matches: the real file + its worktree copy) and blocks a
// resolution that should have succeeded cleanly.
const WALK_SKIP_DIRS = new Set(['node_modules', '.git', '.claude', 'queue', 'instances', 'dist', 'build', 'coverage', '.next', 'target', 'vendor']);

// Bounded recursive search for a file matching `basename` anywhere under `root`. Only
// used as a last-resort fallback (see resolveAgainstRepo below) -- deep_dive tasks review
// a CLONED external repo with an arbitrary, unknowable-in-advance layout, so no fixed
// extraRoots list can generalize the way it can for this package's own repo. Stops at
// maxResults finds. resolveAgainstRepo trusts exactly one match outright; with several it
// first tries to disambiguate by preferring one under a configured code dir (extraRoots)
// before giving up -- so a bare `app.py` still resolves to `server/app.py` in a repo that
// also has, say, a vendored `app.py` somewhere.
function findByBasename(root, basename, maxResults = 10) {
  const found = [];
  function walk(dir) {
    if (found.length >= maxResults) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') {
        // directory not yet created; nothing to process
        return;
      }
      console.error(`[fact-checker] readdirSync failed for ${dir}: ${err.message}${err.code ? ` [${err.code}]` : ''}`);
      return;
    }
    for (const entry of entries) {
      if (found.length >= maxResults) return;
      if (entry.isDirectory()) {
        if (WALK_SKIP_DIRS.has(entry.name) || isArchivedDirName(entry.name)) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name === basename) {
        found.push(path.join(dir, entry.name));
      }
    }
  }
  walk(root);
  return found;
}

// extraRoots: repoRoot-relative dirs to ALSO try prefixing the claimed path with, for
// when a draft writes a bare filename dropped of its real leading directory (e.g. "Files:
// local-client.js" instead of "src/local-client.js" -- confirmed live 2026-07-21: this
// repo's own arch_discovery drafts do exactly this routinely). Previously hardcoded to
// 'backend'/'backend/python_services' -- a DIFFERENT consumer project's layout baked into
// this package's own code, not generalized. This repo's real files live under 'src/',
// which was never tried, so EVERY bare-filename claim against a src/ file false-negatived
// as "missing" and got misreported to review as fabrication. Now sourced from
// getConfig().grepAllowedDirs (the same "consumer configures where real code lives"
// config every other path-scoped tool in this package already uses), not hardcoded.
//
// Falls back to findByBasename() when the direct joins above all miss -- confirmed live
// the SAME session, same root cause, different flavor: a deep_dive draft reviewing a
// CLONED external repo wrote "Files: SummaryCard.tsx" when the real file is nested three
// directories deep (desktop/src/components/ExecutionReport/SummaryCard.tsx). No fixed
// extraRoots list can be known in advance for an arbitrary external repo's layout, so this
// tier searches for it instead -- but only trusts a single, unambiguous match.
// Returns { resolvedPath, resolvedVia } where resolvedVia is:
//   'exact'    -- the claimed path exists verbatim under repoRoot
//   'prefix'   -- it exists once an extraRoot (a configured code dir) is prepended
//   'basename' -- only the filename matched, found by walking the tree (single match, or
//                 a single match under an extraRoot when the bare walk was ambiguous)
// A non-'exact' hit is still a REAL file -- just cited with an imprecise path. Callers use
// resolvedVia to treat that as a citation nit, not fabrication.
function resolveAgainstRepoDetailed(repoRoot, candidatePath, extraRoots = [], gitRef) {
  const normalized = candidatePath.replace(/\\/g, '/').replace(/^\.?\//, '');

  const exact = path.join(repoRoot, normalized);
  if (fs.existsSync(exact)) return { resolvedPath: exact, resolvedVia: 'exact' };

  for (const r of extraRoots) {
    const full = path.join(repoRoot, r, normalized);
    if (fs.existsSync(full)) return { resolvedPath: full, resolvedVia: 'prefix' };
  }

  // A file that exists only on a stacked task's hub branch (not in the working tree): check the
  // git object database at the given ref. Any git failure falls through to the not-found result.
  if (typeof gitRef === 'string' && gitRef.trim() && !gitRef.trim().startsWith('-')) {
    const { execFileSync } = require('child_process');
    let refOk = false;
      try {
        execFileSync('git', ['rev-parse', '--verify', '--quiet', gitRef], { cwd: repoRoot, stdio: 'ignore' });
        refOk = true;
      } catch (e) {
        // ref unknown -- fall through to the basename walk and not-found result.
      }
      if (refOk) {
        try {
          execFileSync('git', ['cat-file', '-e', gitRef + ':' + normalized], { cwd: repoRoot, stdio: 'ignore' });
          return { resolvedPath: path.join(repoRoot, normalized), resolvedVia: 'hub-branch' };
        } catch (e) {
          // file not present at that ref -- fall through.
        }
      }
  }

  const basename = path.basename(normalized);
  const matches = findByBasename(repoRoot, basename);
  if (matches.length === 1) return { resolvedPath: matches[0], resolvedVia: 'basename' };
  if (matches.length > 1 && extraRoots.length) {
    const rootsAbs = extraRoots.map((r) => path.join(repoRoot, r) + path.sep);
    const preferred = matches.filter((m) => rootsAbs.some((ra) => m.startsWith(ra)));
    if (preferred.length === 1) return { resolvedPath: preferred[0], resolvedVia: 'basename' };
  }

  return { resolvedPath: null, resolvedVia: null, candidates: matches.length > 1 ? matches : [] };
}

function resolveAgainstRepo(repoRoot, candidatePath, extraRoots = []) {
  return resolveAgainstRepoDetailed(repoRoot, candidatePath, extraRoots).resolvedPath;
}

function checkFilePaths(text, repoRoot, extraRoots = [], ref) {
  return extractFilePaths(text).map((claimedPath) => {
    // 2026-09-16, PF HUB0109-1/3: `ref` (from resolveGroundingRef -- null for any non-stacked
    // task, so this whole branch is inert there and the check below runs exactly as before)
    // resolves existence against the stacked branch's real TIP via the git object database
    // instead of the shared working tree. A file a sibling task committed to the shared
    // stacked branch does not exist in the working-tree checkout (usually main), so a
    // working-tree-only check would flag the sibling's real file as fabricated. Mirrors the
    // ref treatment existsLiterallyInRepo already uses, and resolveAtRef's own tiers
    // (exact / extraRoot-prefix / unique basename): it returns the resolved repo-relative
    // path or null (null = absent at a valid ref); a real git failure (unknown ref, timeout)
    // throws and is caught below. Neither outcome voids the working-tree verdict -- an
    // unreadable ref degrades to exactly the pre-ref behavior.
    if (ref) {
      try {
        const { resolveAtRef } = require('./stacked-grounding.js');
        const hit = resolveAtRef(repoRoot, ref, claimedPath, extraRoots);
        if (hit) {
          const normalized = String(claimedPath).replace(/\\/g, '/').replace(/^\.?\//, '');
          const roots = (extraRoots || []).map((r) => String(r).replace(/\\/g, '/').replace(/\/$/, '') + '/');
          const resolvedVia = hit === normalized ? 'exact' : (roots.some((r) => hit.startsWith(r)) ? 'prefix' : 'basename');
          return { claimedPath, exists: true, resolvedPath: path.join(repoRoot, hit), resolvedVia };
        }
      } catch (e) {
        // could not confirm against the stacked ref -- fall through to the working-tree check below.
      }
    }
    const { resolvedPath, resolvedVia, candidates } = resolveAgainstRepoDetailed(repoRoot, claimedPath, extraRoots, ref);
    return { claimedPath, exists: !!resolvedPath, resolvedPath, resolvedVia, candidates: candidates || [] };
  });
}

// Fabricated-commit-reference check (2026-08-23, Grimmethy: "use it to harden the
// pipeline" -- caught live via an adhoc task rejected TWICE by a human reviewer for the
// SAME fabrication: the draft claimed "commit 7261944" had already resolved the request,
// with no diff or evidence, and that hash does not exist anywhere in this repo's history.
// checkFilePaths already catches a fabricated FILE reference deterministically before a
// review pass ever spends a token on it -- a fabricated COMMIT reference is the exact same
// failure mode (a specific, checkable, concrete claim invented instead of verified) with
// no equivalent check, so it took two full reject cycles to catch by hand what `git log`
// could have answered in milliseconds on the first attempt.
const COMMIT_CLAIM_RE = /\bcommits?\s+`?([0-9a-f]{7,40})`?\b/gi;

function extractClaimedCommits(text) {
  const matches = [...(text || '').matchAll(COMMIT_CLAIM_RE)].map((m) => m[1].toLowerCase());
  return [...new Set(matches)];
}

const GIT_COMMIT_CHECK_TIMEOUT_MS = 15_000;

// Best-effort, same non-fatal treatment every other git call in this pipeline already
// follows (see staleness-audit.js's own findFilesTouchedSince): a repo with no .git dir,
// git itself unavailable, or any other lookup failure resolves to "unknown" (neither
// confirmed nor flagged as fabricated) rather than a false-positive fabrication flag on
// an environment problem that has nothing to do with the draft's own honesty.
function checkCommitClaims(text, repoRoot) {
  const { execFileSync } = require('child_process');
  return extractClaimedCommits(text).map((hash) => {
    let exists;
    try {
      execFileSync('git', ['cat-file', '-e', `${hash}^{commit}`], {
        cwd: repoRoot, timeout: GIT_COMMIT_CHECK_TIMEOUT_MS, stdio: ['ignore', 'ignore', 'pipe'],
      });
      exists = true;
    } catch (e) {
      // git exits non-zero both for "not a valid object name" (the real fabrication
      // signal, exit 128) AND for "not a git repository at all" (also exit 128) -- the
      // exit code alone can't tell those apart, only the message can. Confirmed live:
      // `git cat-file -e X^{commit}` outside any repo prints "fatal: not a git
      // repository (or any of the parent directories): .git", never mentioning the hash
      // itself -- an environment problem, not evidence about the claim, so it must not
      // read as false the same way an unresolved find-string bug would misreport a
      // config problem as a content problem.
      const stderr = (e.stderr || '').toString();
      // e.code === 'ENOENT' (git binary itself not found) or a timeout (e.signal set)
      // also carries no evidence about the hash -- same unknown treatment.
      exists = (e.code === 'ENOENT' || e.signal || /not a git repository/i.test(stderr)) ? null : false;
    }
    return { claimedHash: hash, exists };
  });
}

// reverts-a-prior-fix (2026-09-08) -- root-caused live: change-review-fix-ac-1 auto-
// drafted (and 2/3-voted APPROVE) a revert of src/decompose-loop-autoroute.js's `throw
// err` back to `continue`, unaware that `throw` was itself the deliberate resolution of a
// DIFFERENT, already-confirmed finding (AC-164, commit 2ef15813) -- change_review flagged
// the same hunk as a "regression" 4 days later with no memory of that history. Grimmethy:
// "That fix seems ghost in the machine to me... fixing the mechanism... stop more
// problems like this from arising." This is the deterministic, git-grounded gate: for a
// Group B `mode: 'edit'` item, find the most recent real commit that touched the exact
// lines being edited (git log -L, same subprocess-call shape/timeout/fail-open contract
// as checkCommitClaims above), and if that commit's subject carries this pipeline's own
// autonomous-fix marker (AC-\d+, confirmed on real fix commits both directly and via
// their PR-merge title) AND the proposed `replace` text substantially reuses what that
// commit REMOVED, this edit is very likely undoing a confirmed fix without knowing it.

const AC_MARKER_RE = /\bAC-\d+\b/;
// Below this many non-whitespace characters, the isolated "changed span" (see
// extractChangedSpan below) is too generic to trust as evidence on its own (a bare "}" or
// ";" reappearing means nothing) -- root-caused live: comparing find/replace's FULL text
// against the prior fix's full removed text (a naive longest-common-substring over both
// whole strings) scored only 12 chars on the real AC-1 case, UNDER a reasonable 20-char
// bar, because AC-1's replace shares a long, boilerplate console.error(...) call with its
// own find that has nothing to do with the actual revert -- the real signal (find's
// "throw err" changing to replace's "continue") is a short, specific token diluted by
// that shared boilerplate in a whole-text comparison. Isolating just the changed span
// first removes the dilution, so a much smaller minimum on THAT span is still precise.
const MIN_CHANGED_SPAN_CHARS = 4;

// Byte offset -> 1-indexed [startLine, endLine] the substring spans in `fileText`.
// Strips the longest common prefix and suffix shared by `oldText`/`newText`, leaving just
// the substantive middle each side changed -- e.g. find "...); throw err; }" / replace
// "...); continue; }" isolates to { oldMiddle: "throw err", newMiddle: "continue" },
// discarding the shared console.error(...) boilerplate around it. This is the actual
// "what did this edit change" signal -- comparing find/replace's FULL text against a
// prior commit's full removed text dilutes on shared boilerplate (see
// MIN_CHANGED_SPAN_CHARS's own comment for the real case this fixes).
const GIT_LOG_LINE_RANGE_TIMEOUT_MS = 15_000;

// Best-effort: any git/env failure (no repo, git missing, timeout, file not found) skips
// this item silently -- same "unknown, never a false flag" contract checkCommitClaims
// establishes. Returns null on no-history-found or any failure, else { hash, subject,
// removedText }.
function findPriorFixForRange(file, startLine, endLine, repoRoot) {
  const { execFileSync } = require('child_process');
  let out;
  try {
    out = execFileSync('git', [
      'log', '-L', `${startLine},${endLine}:${file}`, '-1', '--format=COMMIT:%H%nSUBJECT:%s',
    ], { cwd: repoRoot, timeout: GIT_LOG_LINE_RANGE_TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return null;
  }
  const hashMatch = out.match(/^COMMIT:([0-9a-f]+)$/m);
  const subjectMatch = out.match(/^SUBJECT:(.*)$/m);
  if (!hashMatch || !subjectMatch) return null;
  const removedText = out.split('\n')
    .filter((l) => l.startsWith('-') && !l.startsWith('---'))
    .map((l) => l.slice(1))
    .join('\n');
  return { hash: hashMatch[1], subject: subjectMatch[1], removedText };
}

function checkRevertsAPriorFix(implementResponse, repoRoot) {
  let items;
  try {
    items = JSON.parse(implementResponse);
  } catch (e) {
    return []; // not Group B JSON (Group A / candidate-split / etc.) -- nothing to check
  }
  if (!Array.isArray(items)) items = [items];

  const flags = [];
  for (const item of items) {
    if (!item || item.mode !== 'edit' || !item.file || !item.find || !item.replace) continue;

    const fullPath = path.join(repoRoot, item.file);
    let fileText;
    try { fileText = fs.readFileSync(fullPath, 'utf8'); } catch (e) { continue; }

    const range = lineRangeOf(fileText, item.find);
    if (!range) continue; // find doesn't match the current file -- a different check's problem

    const prior = findPriorFixForRange(item.file, range.startLine, range.endLine, repoRoot);
    if (!prior || !AC_MARKER_RE.test(prior.subject)) continue;

    // Isolate what THIS edit actually changes (strip shared boilerplate around it), then
    // check whether that specific new text is exactly what the prior confirmed fix
    // removed -- not just "some substring overlaps somewhere," which would false-positive
    // on any two lines sharing a `}` or `;`.
    const { newMiddle } = extractChangedSpan(normalizeCode(item.find), normalizeCode(item.replace));
    if (newMiddle.length < MIN_CHANGED_SPAN_CHARS) continue;
    if (!normalizeCode(prior.removedText).includes(newMiddle)) continue;

    flags.push({
      type: 'reverts-a-prior-fix',
      detail: `${item.file}:${range.startLine} -- reverts toward code removed by ${prior.hash.slice(0, 8)} ("${prior.subject}")`,
      commit: prior.hash,
      subject: prior.subject,
    });
  }
  return flags;
}

function extractClaimedRelationships(text) {
  const out = [];
  let match;
  const re = new RegExp(RELATIONSHIP_RE);
  while ((match = re.exec(text)) !== null) {
    out.push({ from: match[1], to: match[2] });
  }
  return out;
}

function checkRelationships(text, repoRoot, extraRoots = []) {
  return extractClaimedRelationships(text).map((rel) => {
    const resolvedFrom = /\.[a-z]+$/i.test(rel.from) ? resolveAgainstRepo(repoRoot, rel.from, extraRoots) : null;
    if (!resolvedFrom) {
      return { ...rel, checked: false, reason: 'claimed source is not a resolvable file path' };
    }
    const content = fs.readFileSync(resolvedFrom, 'utf8');
    const found = content.includes(rel.to);
    return { ...rel, checked: true, resolvedFrom, found };
  });
}

// Third tier, added 2026-07-08 from the agenticloops-ai eval-harness plan (case 6 of the
// golden-dataset design): a documented local-model failure mode is proposing the architecturally
// heavier/riskier fix over a narrow one with no apparent sense of blast radius (see
// Docs/agents/local-delegation.md, "What the local model is bad at"). This is a cheap keyword-adjacency
// heuristic, not a real risk analysis -- same "necessary but not sufficient" caveat as the two
// checks above. It flags drafts that use broad/heavy-change language without ANY nearby
// scoping or risk-acknowledgment language, so Claude's review pass looks at blast radius first
// on exactly the drafts most likely to need it.
const HEAVY_CHANGE_RE = [
  /\brewrite\b/i,
  /\brefactor(?:ing)?\s+the\s+shared\b/i,
  /\bacross all counties\b/i,
  /\bentire (?:registry|codebase|pipeline)\b/i,
  /\ball counties\b/i,
  /\bevery county\b/i,
  /\bglobal(?:ly)?\s+(?:rename|change|refactor)\b/i,
];
const SCOPE_ACK_RE = [
  /\bblast radius\b/i,
  /\bnarrow(?:ly)?[- ]scoped\b/i,
  /\bscoped to\b/i,
  /\bsingle[- ]file\b/i,
  /\bone[- ]file\b/i,
  /\bminimal(?:ly)?[- ]invasive\b/i,
  /\btargeted (?:fix|change)\b/i,
  /\blow[- ]risk\b/i,
];

function checkBlastRadiusBias(text) {
  const heavyHit = HEAVY_CHANGE_RE.find((re) => re.test(text));
  if (!heavyHit) return null;
  if (SCOPE_ACK_RE.some((re) => re.test(text))) return null;
  return {
    pattern: heavyHit.source,
    note: 'draft proposes a broad/heavy change with no visible blast-radius or scoping justification nearby',
  };
}

// Fourth tier, added 2026-07-08: the grounded-value check. This attacks the failure mode that
// constrained decoding structurally CANNOT prevent -- confident fabrication of a plausible,
// grammatically-valid value (a made-up GIS URL or field name). Docs/agents/local-delegation.md
// records this as the worst, most-repeated failure ("fabricated a specific vendor attribution",
// "invented classification codes/filenames"). The prompts explicitly instruct the local model to use a
// placeholder + note rather than invent an unverified URL/field -- an instruction it is
// documented to ignore. This check flags any URL or GIS-style field token in the draft that does
// NOT appear verbatim in the source material the local model was actually given, so a hallucinated value
// surfaces for Claude's review pass instead of riding through as plausible-looking JSON.
//
// Scope is deliberately high-precision (flag-only, necessary-not-sufficient, same as the tiers
// above): URLs (a fabricated one is almost never a false positive) and ALLCAPS_UNDERSCORE tokens
// (the shape of real GIS column names like FCV_CUR / MAIL_ADDR1 -- canonical output field names
// are lowerCamelCase and won't match). Obvious placeholders are exempt because the prompt WANTS
// the local model to use them when it can't verify. A value that appears anywhere in the source (even in a
// sibling example) is treated as grounded -- this catches wholesale invention, not the subtler
// case of copying a real value from the wrong sibling.
const URL_RE = /https?:\/\/[^\s"'`)\]}<>]+/gi;
const GIS_FIELD_RE = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g;
// 2026-10-22: also a dotted host written with letter octets (100.x.y.z, x.x.x.x), the usual way a README
// example hides a real address. Live: chat-plugin 'Multi-chat 1/6' was hard-blocked on http://100.x.y.z:7450.
const PLACEHOLDER_RE = /placeholder|example\.(?:com|org|net)|\bTODO\b|\bFIXME\b|\bTBD\b|XXXX?|\bx\.(?:y\.z|x\.x)\b/i;

// 2026-08-25, root-caused live via a real blocked task: a pure UI change legitimately
// introduced two brand-new JS constants (JOB_TYPE_FAMILIES, JOB_TYPE_FAMILY_BY_SOURCE) as
// part of a real `+const NAME = ...` declaration in its own diff -- both got flagged
// ungrounded-field, correctly-per-the-check's-own-logic (a NEW identifier can never appear
// in a fetch of the CURRENT, unmodified repo, no matter how well-targeted that fetch is;
// see get-grounding-source.js's diff-hunk-header fix from the same investigation, which
// closes the windowing half of this but not this half). This check was built for a
// genuinely different failure mode -- a fabricated EXTERNAL data field (a GIS column name
// like FCV_CUR that's supposed to already exist in some upstream dataset) -- and that
// distinction matters: a value claimed to already exist is fair game to demand grounding
// for; a value the draft's own diff is DEFINING right now cannot be judged against
// grounding that, by construction, predates the definition. Exempts any ALLCAPS_UNDERSCORE
// token that's the subject of a real `+const/let/var NAME = ...` line in the draft's own
// diff -- narrowly scoped to an actual new declaration, not merely "the token appears
// somewhere in the diff" (which would exempt a genuinely fabricated field too, if it
// happened to also be referenced in prose elsewhere in the same draft).
//
// 2026-08-25, second pass, same day: the JS-only const/let/var requirement above was a
// real, live gap -- adhoc tasks touch the WHOLE repo, not just JS, and this pipeline is
// half Python. Confirmed live: WIKILINK_RE = re.compile(...) and PANEL_TOGGLES_HTML =
// _read_asset(...) -- real, legitimate new Python module-level constants, still blocked
// after the fix above shipped, because Python has no const/let/var keyword at all; a
// top-level `NAME = value` IS the declaration. Made the keyword optional (still matches
// the JS shape exactly as before) rather than adding a second, Python-specific regex --
// one pattern, one thing to keep correct. `(?!=)` excludes a comparison (`NAME == x`) from
// matching as a declaration. Anchored to the start of the added line (after only the diff
// `+` and leading whitespace, same as before) so this still can't match a kwarg
// (`func(NAME=value)`) or a dict entry (`"key": NAME`) -- the identifier must be the
// first real token on the line, same discipline as the original keyword-only version.
// 2026-11-02 (stalled-task loop: intakereel annotated module constants such as `RULES: dict[str, bool] = {`, a deploy script's `readonly NAME=` / `export NAME=`): the
// declaration also counts with a Python type annotation between the name and the `=` (`[^=\n]` keeps a `==` comparison and a dict entry out) and with the shell
// keywords export / readonly / local / declare [-flags] (and `export const`) in front. The identifier must still be the first real token on the added line.
// 2026-12-04 (grimm FF-8: `+if ! TRUST_OUT="$(...)"; then`): a shell assignment right after a leading `if`, `elif`, `while`, `until` or `!` (with an optional `!` after the keyword) is a declaration too; a name that is only read ($NAME) is still not.
// 2026-12-23 (SAW: `+const { MARKER: GOAL_TAG_MARKER } = require('./goal-tag-backfill.js')` was hard-blocked 'ungrounded-field' because NEW_DECLARATION_RE only matches when the identifier is the first real token after the keyword -- a name bound under a NEW identifier in a destructuring pattern or import alias was never caught by the exemption). Also covers several names in one pattern and `import * as A_B from`. A name taken over UNCHANGED (`const { A_B } = x`, `import { A_B } from`) is NOT returned -- that is a claim the source module has it, so a made-up one must still be flagged. The property name (left of `:` or `as`) is never returned either.
const NEW_DECLARATION_RE = /^\+\s*(?:(?:if|elif|while|until)\s+(?:!\s*)?|!\s*)?(?:(?:export|const|let|var|readonly|local|declare(?:\s+-[a-zA-Z]+)?)\s+)*([A-Z][A-Z0-9]*_[A-Z0-9_]+)(?:\s*:\s*[^=\n]+?)?\s*=(?!=)/gm;

function extractNewlyDeclaredIdentifiers(text) {
  const out = new Set([...text.matchAll(NEW_DECLARATION_RE)].map((m) => m[1]));
  for (const name of extractDestructuredBindings(text)) out.add(name);
  for (const line of String(text || '').split('\n')) {
    for (const name of extractLaterListNames(line)) out.add(name);
  }
  return out;
}

// 2026-12-24 (SAW: `+let openSeq=0,CHECKLIST_SYNC_CUTOFF_MS=10000;` was blocked, because NEW_DECLARATION_RE only reads the first name after the keyword):
// an ALL_CAPS name that an added const/let/var line declares AFTER a top-level comma, followed by a single `=`. Brackets, quotes and comments are
// skipped, so a name inside a call's arguments, an object or array literal, a string or a comment stays flagged. An unreadable line (unbalanced
// quotes or brackets, unterminated block comment) adds nothing here, and its names stay flagged.
const LATER_LIST_HEAD_RE = /^\+\s*(?:export\s+)?(?:const|let|var)\s+/;
const LATER_LIST_NAME_RE = /^([A-Z][A-Z0-9]*_[A-Z0-9_]+)\s*=(?![=>~])/;
function extractLaterListNames(line) {
  const out = new Set();
  const head = LATER_LIST_HEAD_RE.exec(line);
  if (!head) return out;
  const segments = splitTopLevelCommas(line.slice(head[0].length));
  if (!segments) return out;
  for (const seg of segments.slice(1)) {
    const m = LATER_LIST_NAME_RE.exec(seg.trim());
    if (m) out.add(m[1]);
  }
  return out;
}

// Splits the code after the keyword at commas outside (), [], {}. Quoted spans and comments are blanked. A top-level `;` ends the statement.
// Returns null when the line cannot be read this way (unterminated string or comment, unbalanced brackets).
function splitTopLevelCommas(code) {
  const segs = [];
  let cur = '';
  let depth = 0;
  let lastSig = '';
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      if (end < 0) return null;
      cur += ' ';
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < code.length && code[j] !== ch) { if (ch === '`' && code[j] === '$' && code[j + 1] === '{') return null; if (code[j] === '\\') j++; j++; }
      if (j >= code.length) return null;
      cur += ' ';
      lastSig = ch;
      i = j;
      continue;
    }
    if (ch === '/' && (!lastSig || '(,=:[!&|?{};'.includes(lastSig))) return null;
    if (ch.trim()) lastSig = ch;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) { depth--; if (depth < 0) return null; }
    else if (ch === ';' && depth === 0) { segs.push(cur); return segs; }
    if (ch === ',' && depth === 0) { segs.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (depth !== 0) return null;
  segs.push(cur);
  return segs;
}

// ALL_CAPS names that an added declaration line binds under a NEW name: `const { KEY: A_B } = x`, `import { x as A_B } from`, `import * as A_B from`.
// Only the binding pattern counts: the brace directly after the keyword, followed by `=` or `from`. A brace anywhere else on the line (an object literal, a call
// argument, a type, a comment, a string) holds uses, and a made-up name used there must stay flagged. Unchanged names are not returned.
const RENAME_PATTERN_RE = /^\+\s*(?:export\s+)?(?:(?:const|let|var)\s*\{([^{}]*)\}\s*=(?!=)|import\s*\{([^{}]*)\}\s*from\b)/;
const NAMESPACE_IMPORT_RE = /^\+\s*import\s*\*\s*as\s+([A-Z][A-Z0-9]*_[A-Z0-9_]+)\s+from\b/;
const RENAMED_PART_RE = /^([\w$]+)\s*(?::|\sas\s)\s*([A-Z][A-Z0-9]*_[A-Z0-9_]+)$/;

function extractDestructuredBindings(text) {
  const out = new Set();
  for (const line of String(text || '').split('\n')) {
    const ns = NAMESPACE_IMPORT_RE.exec(line);
    if (ns) out.add(ns[1]);
    const m = RENAME_PATTERN_RE.exec(line);
    if (!m) continue;
    for (const part of (m[1] ?? m[2]).split(',')) {
      const r = RENAMED_PART_RE.exec(part.trim());
      if (r && r[1] !== r[2]) out.add(r[2]);
    }
  }
  return out;
}

// 2026-11-02 (deploy-kit systemd template, premium, parked three times): a name the language or the OS defines is never a repo fact, so no grounding can contain it:
// bash built-ins (BASH_SOURCE, BASH_REMATCH ...), socket constants (AF_INET, AF_INET6, AF_UNIX, SOCK_STREAM ...), NODE_ENV and the React test flag.
// Exact names and three narrow families only; a made-up config key is still checked.
const PLATFORM_CONSTANTS = new Set(['NODE_ENV', 'IS_REACT_ACT_ENVIRONMENT']);
const PLATFORM_CONSTANT_RE = /^(?:BASH_[A-Z]+|AF_[A-Z0-9]+|SOCK_[A-Z]+)$/;
function isPlatformConstant(name) {
  return PLATFORM_CONSTANTS.has(name) || PLATFORM_CONSTANT_RE.test(name);
}

// A template placeholder an ADDED line wraps in @...@ (systemd/sed unit templates: `--backup-to=@BACKUP_TO@`) is substituted at install time: the draft defines it by writing it.
const TEMPLATE_PLACEHOLDER_RE = /@([A-Z][A-Z0-9]*_[A-Z0-9_]+)@/g;
function extractTemplatePlaceholders(text) {
  const out = new Set();
  for (const line of String(text || '').split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    for (const m of line.matchAll(TEMPLATE_PLACEHOLDER_RE)) out.add(m[1]);
  }
  return out;
}

// 2026-10-18, root-caused live (brain-dump 1890's review, this pipeline): a draft that adds an env switch -- read as
// process.env.AGENT_MANAGER_EDIT_FILE_TIERS on an added line of an EXISTING file -- was hard-blocked 'ungrounded-field'
// before any vote. Same class as the newly-declared exemption above: the draft's own diff is what introduces the name, so
// no pre-change grounding can contain it. But an environment variable is introduced by being READ, never by a `NAME =`
// line, so NEW_DECLARATION_RE can never exempt it. Exempts a token an ADDED diff line reads from the environment:
// process.env.NAME / process.env['NAME'], os.environ['NAME'], os.environ.get('NAME', os.getenv('NAME', getenv('NAME',
// and shell ${NAME:-x} / ${NAME-x} / ${NAME:=x} (default-value forms only -- a JS template ${NAME} referencing a constant
// is not an env read and stays checked). Prose, context and removed lines never exempt anything.
// 2026-10-19 (brain-dump 1896's review, blocked on env.AGENT_MANAGER_TRANSIENT_RETRY): an identifier named `env` used as a property access also
// counts -- `env.NAME`, `env['NAME']`, Python `env.get('NAME'` -- because this codebase's own idiom is an injected parameter,
// `function f(url, env = process.env) { ... env.NAME ... }` (lanes.js isSlowEndpoint, capability-ledger.js, transient-retry.js). `\benv\.` still
// matches process.env.NAME (a word boundary sits between '.' and 'e'); `myenv.NAME` does not match. A replay of all 41 historic ungrounded-field
// blocks (2026-10-19) found none this widening would have exempted: it is about the live idiom, not past blocks.
// 2026-12-14 (yield loop FF-2 review): a name read through a helper that is handed the environment -- setting(env, 'NAME') -- or held in a
// `..._ENV = 'NAME'` constant is defined by the diff too; neither form is a `.env.` access or a `NAME =` declaration.
const ENV_READ_RE = /(?:\benv\.|\benv\[\s*['"`]|\benv\.get\(\s*['"]|os\.environ\[\s*['"]|os\.environ\.get\(\s*['"]|(?:os\.)?getenv\(\s*['"])([A-Z][A-Z0-9]*_[A-Z0-9_]+)|\$\{([A-Z][A-Z0-9]*_[A-Z0-9_]+):?[-=]/g;
const ENV_NAME_HANDED_RE = /(?:\(\s*(?:process\.)?env\s*,\s*|\b[A-Z0-9_]*_ENV\s*=\s*)['"]([A-Z][A-Z0-9]*_[A-Z0-9_]+)['"]/g;

function extractEnvReadIdentifiers(text) {
  const out = new Set();
  let inDiff = false;
  for (const line of String(text || '').split('\n')) {
    if (DIFF_META_RE.test(line)) { inDiff = true; continue; }
    if (!inDiff || !line.startsWith('+') || line.startsWith('+++')) continue;
    for (const m of line.matchAll(ENV_READ_RE)) out.add(m[1] || m[2]);
    for (const m of line.matchAll(ENV_NAME_HANDED_RE)) out.add(m[1]);
  }
  return out;
}

// 2026-09-08, root-caused live via a real blocked adhoc task (the analytics-and-discovery.js
// file-decompose child): the draft's own agentic run really did execute `node --check
// newfile.js && echo "NEWFILE_SYNTAX_OK"` in a sandboxed run_bash call, got real, live
// stdout back confirming the check passed, and cited that real result in its own report --
// flagged ungrounded-field anyway, because the marker is GIS_FIELD_RE-shaped (ALL_CAPS with
// underscores) and, being a private verification convention the model invented for its own
// use, can never appear in any real repo source file by definition. This is the 4th
// documented instance of the same false-positive shape (newly-declared constant, a real
// field defined outside the diff's touched files, a field in an unchanged diff context
// line) -- a token whose ONLY appearances are as the literal argument of the draft's own
// `echo` command (and, following an `&&`, that same string echoed right back as real
// captured output) is a self-referential shell artifact, not a claimed data value, no
// matter how literal-substring-match-shaped it happens to be. Narrowly scoped to the
// `echo "TOKEN"` / `echo TOKEN` idiom specifically -- a field that merely resembles this
// shape without actually being quoted as an echo argument anywhere still gets flagged, same
// as before.
const ECHO_MARKER_RE = /\becho\s+"?([A-Z][A-Z0-9]*_[A-Z0-9_]+)"?/g;

function extractEchoMarkers(text) {
  return new Set([...text.matchAll(ECHO_MARKER_RE)].map((m) => m[1]));
}

// 2026-12-24: markers a run_bash command prints (echo or printf), read per part of the command.
// Parts split on && || ; | and newline. A part holding a backtick or $( gives nothing; other parts still count.
// In an echo/printf part a word NAME, NAME:$? or NAME=$? gives NAME. A cut preview's last part is unfinished and ignored.
const RECORDED_PART_SPLIT_RE = /&&|\|\||;|\||\n/;
const RECORDED_PRINT_PART_RE = /^(echo|printf)\b([\s\S]*)$/;
const RECORDED_MARKER_TOKEN_RE = /^([A-Z][A-Z0-9]*_[A-Z0-9_]+)(?:[:=]\$\?|=)?$/;
// 2026-12-30: a capital label a `node -e "..."` command prints itself (`node -e "require('./x'); console.log('LOAD_OK')"`). Read only from the quoted program of a node -e that starts a
// command, and only from a whole statement console.log('LABEL') outside any braces: a condition, a comment, a search command or a concatenation gives nothing.
const NODE_E_PROGRAM_RE = /(?:^|&&|\|\||[;|\n])\s*node\s+-e\s+(?:"((?:[^"\\]|\\[\s\S])*)"|'([^']*)')/g;
const NODE_PRINT_STATEMENT_RE = /^console\.log\(\s*(\\?["'])([A-Z][A-Z0-9]*_[A-Z0-9_]+)\1\s*\)$/;

function nodePrintedLabels(command) {
  const out = [];
  for (const m of command.matchAll(NODE_E_PROGRAM_RE)) {
    let depth = 0;
    for (const statement of (m[1] === undefined ? m[2] : m[1]).split(/[;\n]/)) {
      const printed = depth === 0 && NODE_PRINT_STATEMENT_RE.exec(statement.trim());
      if (printed) out.push(printed[2]);
      depth += (statement.match(/[{(]/g) || []).length - (statement.match(/[})]/g) || []).length;
    }
  }
  return out;
}

function extractRecordedPrintMarkers(command, { cut = false } = {}) {
  const out = new Set();
  if (typeof command !== 'string' || !command) return out;
  for (const label of nodePrintedLabels(command)) out.add(label);
  const parts = command.split(RECORDED_PART_SPLIT_RE);
  if (cut) parts.pop();
  for (const part of parts) {
    // Only the literal text before the first $( or backtick is read; the substitution body never counts.
    const cutAt = part.search(/`|\$\(/);
    let literal = cutAt < 0 ? part : part.slice(0, cutAt);
    // A name touching the cut point (echo NAME$(...)) is not a finished word, so it is dropped.
    if (cutAt >= 0 && /[A-Za-z0-9_]$/.test(literal)) literal = literal.replace(/\S*$/, '');
    const m = RECORDED_PRINT_PART_RE.exec(literal.trim());
    if (!m) continue;
    for (const raw of m[2].trim().split(/\s+/)) {
      const token = raw.replace(/^["']+|["']+$/g, '');
      const t = RECORDED_MARKER_TOKEN_RE.exec(token);
      if (t) out.add(t[1]);
    }
  }
  return out;
}

// The gate reads only the LAST draft attempt's own run_bash calls (task.draftAttempts[last].tiers[].toolCalls.calls[]).
// A call's saved `prints` list is used when present; otherwise its `preview` is read (cut when it ends in an ellipsis).
// Markers in read_file / grep calls, prose, or earlier attempts are never returned here.
function recordedPrintMarkersForGate(task) {
  const out = new Set();
  const attempts = task && Array.isArray(task.draftAttempts) ? task.draftAttempts : [];
  const last = attempts[attempts.length - 1];
  if (!last || !Array.isArray(last.tiers)) return out;
  for (const tier of last.tiers) {
    const calls = tier && tier.toolCalls && Array.isArray(tier.toolCalls.calls) ? tier.toolCalls.calls : [];
    for (const call of calls) {
      if (!call || call.tool !== 'run_bash') continue;
      if (Array.isArray(call.prints)) {
        for (const p of call.prints) if (typeof p === 'string') out.add(p);
        continue;
      }
      if (typeof call.preview !== 'string') continue;
      const cut = call.preview.endsWith('\u2026');
      for (const name of extractRecordedPrintMarkers(call.preview, { cut })) out.add(name);
    }
  }
  return out;
}

// 2026-12-22 (printed-and-read marker): a capital-letter marker that the draft's own ADDED lines
// both print (echo or printf) and read back (inside a regex literal, or on a line that calls
// grep, match or matchAll) is a script artifact the draft defines for itself, not a claimed value.
// The print and the read must sit on different added lines. A name that is only read, or only
// printed, stays flagged. Context and removed lines never count.
const MARKER_NAME_RE = /\b([A-Z][A-Z0-9]*_[A-Z0-9_]+)\b/g;
const MARKER_PRINT_RE = /\b(?:echo|printf)\b/;
const MARKER_READ_CALL_RE = /\b(?:grep|match|matchAll)\b/;
const MARKER_REGEX_LITERAL_RE = /\/[^/\n]*\//g;

function extractPrintedAndReadMarkers(text) {
  const printedAt = new Map();
  const readAt = new Map();
  const addAt = (map, name, index) => {
    if (!map.has(name)) map.set(name, new Set());
    map.get(name).add(index);
  };
  String(text || '').split('\n').forEach((line, index) => {
    if (!line.startsWith('+') || line.startsWith('+++')) return;
    const body = line.slice(1);
    if (MARKER_PRINT_RE.test(body)) {
      for (const m of body.matchAll(MARKER_NAME_RE)) addAt(printedAt, m[1], index);
    }
    const readNames = new Set();
    for (const lit of body.matchAll(MARKER_REGEX_LITERAL_RE)) {
      for (const m of lit[0].matchAll(MARKER_NAME_RE)) readNames.add(m[1]);
    }
    if (MARKER_READ_CALL_RE.test(body)) {
      for (const m of body.matchAll(MARKER_NAME_RE)) readNames.add(m[1]);
    }
    for (const name of readNames) addAt(readAt, name, index);
  });
  const out = new Set();
  for (const [name, printLines] of printedAt) {
    const readLines = readAt.get(name);
    if (!readLines) continue;
    if ([...printLines].some((p) => [...readLines].some((r) => r !== p))) out.add(name);
  }
  return out;
}

// 2026-08-25, root-caused live via a real blocked adhoc task: a human design-decision note
// in the task's own promptContext.rawText named a real third-party webhook service by name
// ("Default to ntfy") without ever spelling out its literal URL -- the draft correctly cited
// https://ntfy.sh and https://ntfy.sh/docs/publish/ as justification/documentation for that
// choice, and both got flagged ungrounded-url, because the literal URL string can never
// appear in local grounding material for a service that lives entirely outside this repo.
// Same category of false positive as the newly-declared-field exemption above: a value the
// human's OWN material authorized by name is not the same thing as a value the draft invented
// out of nothing, even though a literal substring match can't tell those apart. Narrowly
// scoped: only exempts a URL whose domain's own name was independently named somewhere in the
// source material the drafter was given (a fabricated domain the human never mentioned still
// gets flagged, same as before). Root length>=3 guard avoids a short/common label (e.g. a "co"
// or "io" TLD-adjacent segment) incidentally matching unrelated prose.
// 2026-08-25, root-caused live via a real blocked adhoc task (a Hardware tab UI diff):
// the draft's own comment correctly cited AGENT_MANAGER_MIN_FREE_VRAM_MB -- a real,
// pre-existing env var defined in gpu-guard.js -- as justification for surfacing VRAM
// headroom in the new UI, and got flagged ungrounded-field anyway. sourceText is built
// from files the DIFF itself touches/cites (get-grounding-source.js's own windowing);
// a frontend-only diff never touches gpu-guard.js, so the live-repo grounding fetch never
// had a chance to include it, even though the field is completely real. Same root shape
// as the ntfy.sh URL fix and the newly-declared-field fix -- a literal-substring-match
// check can't distinguish "fabricated" from "real, just defined somewhere the fetch
// didn't happen to look" -- but more general than either: this covers ANY real existing
// identifier from ANYWHERE in the actual tracked repo, not just ones the task's own
// rawText happened to name or ones newly declared in this same diff. Uses `git grep`
// (same "shell out to git for a real repo-content check" convention checkCommitClaims
// above already uses) rather than a hand-rolled directory walk -- fast, respects
// .gitignore, and this is already a git repo by the time review ever runs. Same
// non-fatal, fail-toward-still-flagging treatment as checkCommitClaims: any failure
// (no repo, git missing, timeout) means "could not confirm," not "confirmed grounded" --
// a check that silently stopped protecting against real fabrication on an environment
// hiccup would be worse than the false positive this exists to fix.
const REPO_GREP_TIMEOUT_MS = 15_000;

// 2026-09-08, root-caused live: this git-grep runs against repoRoot's plain WORKING TREE
// checkout -- for a stacked task, that's whatever branch happens to be checked out there
// (usually main), never the shared stacked branch a sibling task may have already
// committed the cited value to. A stacked task correctly citing a sibling's real,
// committed-but-unmerged value used to get "cites a value that appears nowhere in its real
// grounding source" -- this gate's own comments call that "almost never a false positive,"
// so the false positive was silent and hard-blocking. `ref`, when given (from
// resolveGroundingRef -- null for any non-stacked task, so behavior there is unchanged),
// checks the stacked branch's real tip via git's object database instead of the working
// tree.
// Detailed form of the non-ref git-grep check. Same command and timeout as before, but
// reports the outcome instead of collapsing every failure to false. 'match' = exit 0,
// 'no-match' = exit 1, 'git-error' = any other throw (timeout, bad cwd, git missing).
const REPO_GREP_RETRY_TIMEOUT_MS = 90_000;
let longGrepRetriesLeft = 5;   // per process: a draft naming many invented values must not hold a reviewer for hours
function grepLiteralInRepoDetail(value, repoRoot, run = require('child_process').execFileSync) {
  const grep = (timeout) => run('git', ['grep', '-q', '-F', '-e', value], { cwd: repoRoot, timeout, stdio: 'ignore' });
  try {
    try {
      grep(REPO_GREP_TIMEOUT_MS);
    } catch (err) {
      // A lookup that ran out of time has not shown that the value is absent: ask once more with longer to answer.
      if (err.code !== 'ETIMEDOUT' || longGrepRetriesLeft <= 0) throw err;
      longGrepRetriesLeft -= 1;
      console.error(`[fact-check] git grep for ${value} in ${repoRoot} gave no answer in ${REPO_GREP_TIMEOUT_MS / 1000}s -- asking again`);
      grep(REPO_GREP_RETRY_TIMEOUT_MS);
    }
    return { found: true, outcome: 'match', errorCode: null, exitStatus: 0, signal: null };
  } catch (err) {
    if (err.status === 1 && !err.signal) {
      return { found: false, outcome: 'no-match', errorCode: null, exitStatus: 1, signal: null };
    }
    console.error(`[fact-check] git grep for ${value} in ${repoRoot} failed (${err.code || 'exit ' + err.status}) -- not found is unproven`);
    return {
      found: false,
      outcome: 'git-error',
      errorCode: err.code ?? null,
      exitStatus: err.status ?? null,
      signal: err.signal ?? null,
    };
  }
}

function existsLiterallyInRepo(value, repoRoot, ref) {
  if (!repoRoot) return false;
  if (ref) {
    try {
      const { grepAtRef } = require('./stacked-grounding.js');
      return grepAtRef(repoRoot, ref, value) !== '';
    } catch (e) {
      return false; // could not confirm against the stacked ref -- treat as unconfirmed, not grounded.
    }
  }
  return grepLiteralInRepoDetail(value, repoRoot).found;
}

// 2026-08-26, root-caused live via a real blocked adhoc task (the Job List family-
// grouping change): PERFORMANCE_FIX_CANDIDATES -- a real field that had existed in
// index.html for six days before this draft touched the file -- got flagged
// ungrounded-field anyway, because it happened to sit in an UNCHANGED context line of
// the draft's own diff (the very first line of its first hunk). checkGroundedValues
// scans draftText as one undifferentiated blob, so a diff's context/removed lines --
// which by construction already existed in the pre-diff file and can never be
// something the draft newly claims -- get scanned exactly like a real `+` addition.
// The existsLiterallyInRepo git-grep fallback is supposed to catch real-but-elsewhere
// values like this, but it depends on a live, populated repoRoot at review time (a
// torn-down task worktree makes it silently fail-closed) -- worth having, but not a
// substitute for not flagging a context line in the first place. Strips diff
// metadata/context/removed lines down to blank before the URL/field regexes ever see
// them; a genuine `+` addition (or non-diff prose, which passes through untouched --
// this is deliberately NOT a diff-only check, since a plain implementResponse with no
// embedded diff at all should keep scanning every line same as before) still gets
// scanned exactly as before.
const DIFF_META_RE = /^(?:diff --git |index [0-9a-f]|--- |\+\+\+ |@@ )/;

function stripUnchangedDiffLines(text) {
  let inDiff = false;
  return text.split('\n').map((line) => {
    if (DIFF_META_RE.test(line)) { inDiff = true; return ''; }
    if (!inDiff) return line; // prose (or a plain-text draft with no diff at all)
    if (line === '') return ''; // a blank line inside a hunk is a context line whose trailing space was stripped (common in model-written diffs): not prose, and not the end of the block
    if (line.startsWith(' ')) return ''; // context line -- pre-existing, never a new claim
    if (line.startsWith('-')) return ''; // removed line -- pre-existing, never a new claim
    if (line.startsWith('+')) return line; // real addition -- a genuine new claim
    inDiff = false; // not a valid diff line (prose, bullet, indented text, etc.) -- exit diff block
    return line;
  }).join('\n');
}

// 2026-10-08 (TaxHarvest http_get_bytes cache task): the draft's NEW test file used `http://ex.com/report/a.pdf` as an input fixture and the URL got flagged
// ungrounded-url, escalating a correct draft to needs-clarification. A URL string that exists only as a literal in a test file the diff itself adds is
// the draft's own test data, not a claim about anything in the repo -- the same reason a newly-declared constant is exempt above. Narrow: the URL must
// appear on an added line of at least one test file AND on no added line of a non-test file (so a URL a production file also relies on is still checked),
// and prose never exempts anything (a URL only ever cited in prose is still a claim).
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|specs?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.py$/;

function urlsOnlyInAddedTestFiles(text) {
  const inTest = new Set();
  const inProd = new Set();
  let file = null;
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^diff --git a\/\S+ b\/(\S+)/);
    if (m) { file = m[1]; continue; }
    if (!file || !line.startsWith('+') || line.startsWith('+++')) continue;
    for (const raw of line.match(URL_RE) || []) {
      const url = raw.replace(/[.,;:]+$/, '');
      (TEST_FILE_RE.test(file) ? inTest : inProd).add(url);
    }
  }
  return new Set([...inTest].filter((u) => !inProd.has(u)));
}

// 2026-10-19, root-caused live (brain-dump 1891's review): an ALL_CAPS dummy string in an ADDED unit test ('SENTINEL_THOUGHT', a stand-in for
// model thinking text) was hard-blocked 'ungrounded-field', although urlsOnlyInAddedTestFiles above already exempts a URL that lives only in
// the draft's own test data. Same reason, narrower on purpose: the token must sit INSIDE A STRING LITERAL on an added line of at least one
// test file and appear on no added line of a non-test file -- and nowhere outside a string literal in a test file either. A bare identifier
// in test code (`x = INVENTED_FIELD_NAME`) is a reference to a symbol that should exist, so it stays checked (test 'an ungrounded ALLCAPS
// field in a test file is still flagged'); prose neither exempts nor un-exempts anything. Replayed over every historic ungrounded-field
// block (41 blocks, 28 tasks, 2026-10-19) it would have exempted two names -- FOO_BAR_BAZ and RETRY_BACKOFF_CAP, both string fixtures in
// tests of the checkers themselves -- and kept the other 39. (1889's similar sentinel passed only because its lowercase suffix defeated
// GIS_FIELD_RE's trailing \b, by accident.)
const STRING_LITERAL_RE = /(['"`])(?:\\.|(?!\1)[^\\])*\1/g;

function fieldsOnlyInAddedTestFiles(text) {
  const inTestStrings = new Set();
  const elsewhere = new Set();
  let file = null;
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^diff --git a\/\S+ b\/(\S+)/);
    if (m) { file = m[1]; continue; }
    if (!file || !line.startsWith('+') || line.startsWith('+++')) continue;
    if (!TEST_FILE_RE.test(file)) { for (const f of line.match(GIS_FIELD_RE) || []) elsewhere.add(f); continue; }
    for (const lit of line.match(STRING_LITERAL_RE) || []) for (const f of lit.match(GIS_FIELD_RE) || []) inTestStrings.add(f);
    for (const f of line.replace(STRING_LITERAL_RE, ' ').match(GIS_FIELD_RE) || []) elsewhere.add(f);
  }
  return new Set([...inTestStrings].filter((f) => !elsewhere.has(f)));
}

// 2026-10-24 (chat plugin HUB0003-05, vendoring dockview-core): the body of a THIRD-PARTY file the draft vendors into the repo is not the draft's claim
// about anything -- a 540 KB minified library carries hundreds of constants and URLs (ENABLE_TRACKING, http://www.w3.org/2000/svg, ...) that no task text or
// repo grounding can contain, and the review was hard-blocked 'ungrounded-field' / 'ungrounded-url' before any vote, with no way to pass a legitimate
// vendoring. Drops every diff section whose file is vendored (a vendor/, vendored/, third_party/ or node_modules/ directory, or a .min.js / .min.css
// file) from what is scanned. Narrow: only the vendored file's own section is dropped; prose, the README that records the source, and every
// non-vendored file in the same diff are still scanned (a fabricated value in a README still flags).
const VENDORED_FILE_RE = /(?:^|\/)(?:vendor|vendored|third_party|node_modules)\/|\.min\.(?:js|css)$/;

function stripVendoredDiffSections(text) {
  let skipping = false;
  return String(text || '').split('\n').map((line) => {
    const m = line.match(/^diff --git a\/\S+ b\/(\S+)/);
    if (m) skipping = VENDORED_FILE_RE.test(m[1]);
    return skipping ? '' : line;
  }).join('\n');
}

const { isCodeAddressUrl, extractStdlibConstants, namesOnUnchangedOrRemovedLines, errorCodeNames, fsConstantsAliasNames, NODE_ERROR_CODES } = require('./fact-check-exemptions.js');

// 2026-12-24: a name is exempt only where the draft DEFINES it (array destructuring, a Python tuple at statement level, the new name of a { key: NEW } rename,
// the first argument of a throw, an err.code assignment) or it is a real fs.constants key. A bare name inside { } reads a key and declares nothing. Only hunk lines count.
const NEW_DECL_KIND_RE = /^\s*(?:const|let|var)\s+(\[|\{)([^\]}]*)[\]}]\s*=\s*(.*)$/;
const NEW_DECL_PY_TUPLE_RE = /^\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)+)\s*=(?!=)/;
const NEW_DECL_PY_FROM_IMPORT_RE = /^\s*from\s+[\w.]+\s+import\b/;
const NEW_DECL_REQUIRE_RE = /^\s*(?:await\s+)?(?:require|import)\s*\(/;
// atStatementLevel: false inside an open bracket (a call's argument list on its own line is not a tuple assignment).
function declaredNewNames(addedLine, atStatementLevel = true) {
  const out = new Set();
  if (typeof addedLine !== 'string') return out;
  const line = addedLine.startsWith('+') && !addedLine.startsWith('+++') ? addedLine.slice(1) : addedLine;
  if (NEW_DECL_PY_FROM_IMPORT_RE.test(line)) return out;
  const d = NEW_DECL_KIND_RE.exec(line);
  if (d) {
    if (NEW_DECL_REQUIRE_RE.test(d[3])) return out;
    const isArray = d[1] === '[';
    for (const part of d[2].split(',')) {
      const bare = part.trim().replace(/^\.\.\./, '');
      let name = null;
      if (isArray) name = bare.split('=')[0].trim();
      else if (bare.includes(':')) name = bare.split(':')[1].split('=')[0].trim();
      if (name && /^[A-Za-z_$][\w$]*$/.test(name)) out.add(name);
    }
    return out;
  }
  const p = atStatementLevel ? NEW_DECL_PY_TUPLE_RE.exec(line) : null;
  if (p) for (const part of p[1].split(',')) out.add(part.trim());
  return out;
}
// Net open brackets an added line leaves open (opens minus closes), so a Python tuple inside a call's argument list is not counted as a statement.
function bracketDelta(addedLine) {
  const body = String(addedLine).replace(/^\+/, '');
  return (body.match(/[(\[{]/g) || []).length - (body.match(/[)\]}]/g) || []).length;
}
// The hunk lines of a diff section: a line counts only inside a hunk (after an @@ header, until the next diff --git header).
function hunkLinesOfDiff(diffText) {
  const out = [];
  let inHunk = false;
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; continue; }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (inHunk) out.push(line);
  }
  return out.join('\n');
}
// A thrown or raised call whose FIRST argument is the name. Not throw new Error(f('NAME')): there the name is not the first argument.
const THROWN_FIRST_ARG_RE = /\b(?:throw|raise)\s+(?:new\s+)?[A-Za-z_$][\w$.]*\(\s*['"]([A-Z][A-Z0-9]*_[A-Z0-9_]+)['"]/;
const COMMENT_LINE_RE = /^\+\s*(?:\/\/|#|\/\*|\*)/;
// err.code = 'NAME' (an error object's code). A comparison (err.code === 'NAME') has a second '=' and does not match.
const ERR_CODE_ASSIGN_RE = /\berr(?:or)?\.code\s*=\s*['"]([A-Z][A-Z0-9]*_[A-Z0-9_]+)['"]/;
// 2026-12-26 (SAW FF-6: `+    e.code = 'LEDGER_MISSING';` was blocked ungrounded-field): any receiver's `.code = 'NAME'` (a whole added statement, not a comparison: `(?!=)` rejects `==`/`===`)
// and an object-literal `code: 'NAME'` that starts its added line. Anchored to the line start so prose, a string or a trailing comment never defines a name.
const ERR_CODE_PROPERTY_RE = /^\+\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.code\s*=(?!=)\s*['"]([A-Z][A-Z0-9]*_[A-Z0-9_]+)['"]\s*;?\s*$/;
const ERR_CODE_OBJECT_RE = /^\+\s*code\s*:\s*['"]([A-Z][A-Z0-9]*_[A-Z0-9_]+)['"]\s*,?\s*$/;
const DRAFT_TEST_PATH_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)__tests__\/|(?:^|\/)tests?\/|(?:^|\/)test_[^/]*\.py$|_test\.py$/;
// Error-code names on the added lines: only a throw/raise line's code argument and an err.code assignment count. Comments and other { code: X } properties do not.
function errorCodeCandidates(lines, file) {
  const out = new Set();
  const throwLines = lines.filter((l) => !COMMENT_LINE_RE.test(l) && /\b(?:throw|raise)\b/.test(l));
  for (const n of errorCodeNames(throwLines, file)) out.add(n);
  if (!DRAFT_TEST_PATH_RE.test(file)) {
    for (const l of lines) { if (COMMENT_LINE_RE.test(l)) continue; const m = ERR_CODE_ASSIGN_RE.exec(l) || ERR_CODE_PROPERTY_RE.exec(l) || ERR_CODE_OBJECT_RE.exec(l); if (m) out.add(m[1]); }
  }
  return out;
}
// Names read as a member or key on an added line (row.NAME, arr[NAME], row['NAME']). A definition elsewhere in the diff does not free such a name.
const MEMBER_READ_RE = /(?:\.\s*|(?<=[A-Za-z0-9_$)\]])\[\s*['"]?)([A-Z][A-Z0-9]*_[A-Z0-9_]+)\b/g;
function namesReadAsMembers(lines) {
  const out = new Set();
  for (const l of lines) for (const m of l.matchAll(MEMBER_READ_RE)) out.add(m[1]);
  return out;
}

// The draft's own diff: the text after the LAST line that is exactly the DIFF marker, so a marker quoted inside a line does not move the start.
function diffSectionOf(draftText) {
  const lines = String(draftText || '').split('\n');
  let at = -1;
  for (let k = 0; k < lines.length; k++) if (lines[k].trim() === '=== DIFF ===') at = k;
  return at === -1 ? '' : lines.slice(at + 1).join('\n');
}

function addedLinesByFile(diffText) {
  const out = [];
  let cur = null;
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('+++ ')) { cur = { file: line.slice(4).replace(/^b\//, ''), lines: [] }; out.push(cur); continue; }
    if (cur && line.startsWith('+') && !line.startsWith('+++')) cur.lines.push(line);
  }
  return out;
}

// An evidence label: a PASS/FAIL line made only of NAME=value pairs (LOAD_EXIT=0, ISLENDABLE_CALLS=3). Any line with prose around the pairs is not one.
function isEvidenceLabelOnly(name, draftText) {
  const occ = new RegExp('(?<![A-Za-z0-9_])' + name + '(?![A-Za-z0-9_])', 'g');
  const evidenceLine = /^ *(?:PASS|FAIL)(?![A-Za-z])[ :]*(?:[A-Z0-9_]+=[^ ]+ *)+$/;
  if ((diffSectionOf(draftText).match(occ) || []).length) return false;
  let seen = false;
  for (const line of String(draftText).split('\n')) {
    if (!(line.match(occ) || []).length) continue;
    seen = true;
    if (!evidenceLine.test(line)) return false;
  }
  return seen;
}

function checkGroundedValues(draftText, sourceText, repoRoot, ref, newlyDeclared, recordedMarkers, sourceLabel, options = {}) {
  // groundingFailed: the grounding build failed (not merely absent). Report one unverified finding instead of silently returning [].
  const groundingFailed = options.groundingFailed === true;
  if (!sourceText && !groundingFailed) return [];
  if (!sourceText) {
    return [{ type: 'ungrounded-field', detail: 'ungrounded-field: grounding build failed, so the cited values in this draft were not checked against their source', citedValue: null, groundingSource: null, groundingExcerpt: '' }];
  }
  const flags = [];
  const scannableText = stripUnchangedDiffLines(stripVendoredDiffSections(draftText));
  const testFixtureUrls = urlsOnlyInAddedTestFiles(draftText);
  if (newlyDeclared === undefined) {
    newlyDeclared = extractNewlyDeclaredIdentifiers(draftText);
  }
  const envReads = extractEnvReadIdentifiers(draftText);
  const testFixtureFields = fieldsOnlyInAddedTestFiles(draftText);
  const echoMarkers = new Set([...extractEchoMarkers(draftText), ...(recordedMarkers || [])]);
  const printedAndRead = extractPrintedAndReadMarkers(draftText);
  const templatePlaceholders = extractTemplatePlaceholders(draftText);
  const stdlibConstants = extractStdlibConstants(draftText);   // os.SEEK_END, stat.S_IXUSR ...: see src/fact-check-exemptions.js

  // 2026-12-24: names the draft's own diff or the language defines (helpers above); isEvidenceLabelOnly is the evidence-label rule.
  const diffPart = diffSectionOf(draftText);
  const addedFiles = addedLinesByFile(diffPart);
  const allAddedLines = addedFiles.flatMap((f) => f.lines);
  const addedIdents = new Set(allAddedLines.join('\n').match(/[A-Za-z_$][A-Za-z0-9_$]*/g) || []);
  const codeDefined = new Set([...namesOnUnchangedOrRemovedLines(hunkLinesOfDiff(diffPart))].filter((n) => !addedIdents.has(n)));
  for (const f of addedFiles) {
    for (const n of errorCodeCandidates(f.lines, f.file)) codeDefined.add(n);
    let depth = 0;
    for (const l of f.lines) {
      for (const n of declaredNewNames(l, depth === 0)) codeDefined.add(n);
      depth = Math.max(0, depth + bracketDelta(l));
    }
    if (!DRAFT_TEST_PATH_RE.test(f.file)) {
      for (const l of f.lines) { if (COMMENT_LINE_RE.test(l)) continue; const t = THROWN_FIRST_ARG_RE.exec(l); if (t) codeDefined.add(t[1]); }
    }
  }
  for (const n of namesReadAsMembers(allAddedLines)) codeDefined.delete(n);
  const quotedInProductionCode = new Set();
  for (const f of addedFiles) {
    if (DRAFT_TEST_PATH_RE.test(f.file)) continue;
    for (const l of f.lines) for (const m of l.matchAll(/['"]([A-Z][A-Z0-9]*_[A-Z0-9_]+)['"]/g)) quotedInProductionCode.add(m[1]);
  }
  const fsAliases = [...fsConstantsAliasNames(allAddedLines, '')];
  const fsReadCode = allAddedLines.join('\n');
  const fsConstantKeys = new Set(Object.keys(require('fs').constants));
  const readsFsConstant = (field) => fsConstantKeys.has(field) && fsAliases.some((a) => new RegExp('(?<![A-Za-z0-9_$.])' + a + '[.]' + field + '(?![A-Za-z0-9_])').test(fsReadCode));

  const urls = [...new Set(scannableText.match(URL_RE) || [])];
  for (const raw of urls) {
    const url = raw.replace(/[.,;:]+$/, ''); // strip trailing sentence punctuation
    if (PLACEHOLDER_RE.test(url)) continue;
    if (isCodeAddressUrl(url)) continue;   // a template the code fills in, or this machine's loopback address: code, not a cited fact
    if (testFixtureUrls.has(url)) continue;
    if (sourceText.includes(url)) continue;
    if (isNamedServiceUrl(url, sourceText)) continue;
    if (existsLiterallyInRepo(url, repoRoot, ref)) continue;
    flags.push({ type: 'ungrounded-url', detail: url, citedValue: url, groundingSource: sourceText, groundingExcerpt: sourceText.slice(0, 200) });
  }

  const allowedExitNames = options.allowedExitNames instanceof Set ? options.allowedExitNames : new Set();
  const fields = [...new Set(scannableText.match(GIS_FIELD_RE) || [])];
  for (const field of fields) {
    if (PLACEHOLDER_RE.test(field)) continue;
    if (newlyDeclared.has(field)) continue;
    if (envReads.has(field)) continue;
    if (testFixtureFields.has(field)) continue;
    if (echoMarkers.has(field)) continue;
    if (printedAndRead.has(field)) continue;
    if (templatePlaceholders.has(field)) continue;
    if (isPlatformConstant(field)) continue;
    if (stdlibConstants.has(field)) continue;
    if (codeDefined.has(field)) continue;
    if (NODE_ERROR_CODES.has(field) && quotedInProductionCode.has(field)) continue;
    if (readsFsConstant(field)) continue;
    if (isEvidenceLabelOnly(field, draftText)) continue;
    if (allowedExitNames.has(field)) continue;
    if (sourceText.toLowerCase().includes(field.toLowerCase())) continue;
    if (existsLiterallyInRepo(field, repoRoot, ref)) continue;
    flags.push({ type: 'ungrounded-field', detail: sourceLabel ? `${field} (checked against ${sourceLabel})` : field, citedValue: field, groundingSource: sourceText, groundingExcerpt: sourceText.slice(0, 200) });
  }

  return flags;
}

// A file:line citation is a "path.ext:NN" token (e.g. src/foo.js:42). Confirmed iff its
// exact string appears in the grounding sourceText (mirrors the literal-substring-match
// convention checkGroundedValues uses above). Lines carrying at least one unconfirmed
// citation are the "offending lines" the hard guard strips.
// (?<![A-Za-z0-9_.\-/:]) rejects a match preceded by any path-like character or a
// "/" or ":" -- i.e. it must not be the tail of a longer token. This is what keeps a
// URL like "https://example.com:8080/docs" from silently matching on its
// "om:8080" tail (confirmed live: that false hit would otherwise trip the
// pre-flight citation gate on a perfectly legitimate citation of a real file in the
// same sentence). Also restricts the extension to real file extensions so generic
// words ("com", "net", "org") can never read as "a path".
const FILE_LINE_CITATION_RE = /(?<![A-Za-z0-9_.\-/:])[A-Za-z0-9_\-./]+\.(?:js|jsx|ts|tsx|mjs|cjs|rs|py|json|md|csv|sh|yml|yaml|html|css|toml|txt|lock|cfg|ini|env|xml|sql)\b:[0-9]+/g;

function checkFileLineCitations(draftText, sourceText, repoRoot = null, extraRoots = [], gitRef) {
  const warnings = [];
  const unconfirmedCitations = [];
  // No grounding material -> nothing to strip, but the symbol-presence warning below reads the REPO (not sourceText), and local-draft's pre-filter calls
  // checkDraft WITHOUT a sourceText: returning here used to switch the whole HUB0136 warning off on the one path that persists it.
  if (sourceText) {
    for (const line of draftText.split('\n')) {
      const tokens = (line.match(FILE_LINE_CITATION_RE) || []).filter((t) => !t.includes('://')); // skip URL host:port
      if (tokens.length === 0) continue;
      if (tokens.some((t) => !sourceText.includes(t))) unconfirmedCitations.push(line);
    }
  }

  // Symbol-presence warning (HUB0136 1/3): a backtick-quoted identifier cited on the same
  // line as a file:line citation should actually exist in the cited file's content -- a
  // draft that cites "src/foo.js:42" and names `barBaz` as living there is making a
  // checkable claim the file-existence check above can't see (the file IS real, only the
  // named symbol is not in it). A miss pushes a WARNING-ONLY entry (severity: 'warning')
  // -- it never strips a line, throws, or flips any pass/fail status, by design.
  // Fail-open, same convention as preValidateCitedPaths: no repoRoot, an unresolvable
  // path, an unreadable file, or an identifier not sitting on a citation line all mean
  // "could not check", which produces NO warning (a warning that fires on environment
  // hiccups would be noise).
  if (repoRoot) {
    // Lazy require of a leaf module (./lib/backtick-identifiers.js has no imports; it used to be required from
    // task-anchor-files.js, which requires this file, a cycle). Same in-function require convention
    // existsLiterallyInRepo uses for ./stacked-grounding.js above.
    let backtickIdentifiers;
    try {
      ({ backtickIdentifiers } = require('./lib/backtick-identifiers.js'));
    } catch {
      backtickIdentifiers = null; // could not load the helper -> fail-open, no warnings
    }
    if (typeof backtickIdentifiers === 'function') {
      const citedPaths = [...new Set(
        (draftText.match(FILE_LINE_CITATION_RE) || [])
          .filter((t) => !t.includes('://'))
          .map((t) => t.slice(0, t.lastIndexOf(':'))),
      )];
      const fileContents = new Map();
      for (const claimedPath of citedPaths) {
        try {
          const { resolvedPath } = resolveAgainstRepoDetailed(repoRoot, claimedPath, extraRoots, gitRef);
          if (resolvedPath) fileContents.set(claimedPath, fs.readFileSync(resolvedPath, 'utf8'));
        } catch { /* unreadable/unresolvable -> fail-open, no warning */ }
      }
      const lines = draftText.split('\n');
      for (const identifier of backtickIdentifiers(draftText)) {
        // File-path identifiers are not symbols: they carry a separator, end in a real
        // file extension, or ARE one of the draft's own cited paths.
        if (identifier.includes('/') || identifier.includes('\\')) continue;
        if (/\.(?:js|jsx|ts|tsx|mjs|cjs|rs|py|json|md|csv|sh|yml|yaml|html|css|toml|txt|lock|cfg|ini|env|xml|sql)$/.test(identifier)) continue;
        if (citedPaths.includes(identifier)) continue;
        // The cited file = the file:line citation on the SAME line as the identifier
        // (an identifier far from any citation has no cited file to check against).
        let citedFile = null;
        for (const line of lines) {
          if (!line.includes('`' + identifier)) continue;
          const token = (line.match(FILE_LINE_CITATION_RE) || []).find((t) => !t.includes('://'));
          if (token) { citedFile = token.slice(0, token.lastIndexOf(':')); break; }
        }
        if (citedFile === null || !fileContents.has(citedFile)) continue;
        const fileContent = fileContents.get(citedFile);
        if (!fileContent.includes(identifier)) {
          warnings.push({ type: 'symbol-not-found-in-cited-file', identifier, citedFile, severity: 'warning' });
        }
      }
    }
  }

  return { unconfirmedCitations, warnings };
}

const { KNOWN_PRODUCT_NAMES, findBasenameInRepo } = require('./product-names.js');

// A token inside a web address is not a file path: a URL with a scheme, or one starting with "//" (the address ends at whitespace, a quote, a bracket, a comma,
// ";" or "|", so a path written after it is still checked). Only preValidateCitedPaths' bare-path pass skips them; every "path:NN" citation is checked as before.
const WEB_ADDRESS_RE = /(?:\b[A-Za-z][A-Za-z0-9+.\-]*:\/\/|(?<![A-Za-z0-9_.\-/\\:])\/\/)[^\s"'`<>()[\]{},;|]*/g;

// Pre-fact-check gate for project_search / arch_import (2026-09-08 brain-dump request):
// those two sources' implement drafts are plain prose citing specific files and line
// numbers as evidence for a claim, not a Group B diff -- checkDraft's own fabricated-path
// handling (checkFilePaths/extractCreateModeTargets) is tuned for a diff's claimed file
// targets, not for "does this cited evidence actually exist". This is a cheaper, narrower
// check meant to run BEFORE the rest of the fact-checker: does every path token the draft
// cites actually resolve in the repo, and does every "path:NN" line-number citation point
// at a line that exists in that file. Extracts BOTH shapes citeFileLineCitations already
// distinguishes -- FILE_LINE_CITATION_RE ("path.ext:NN") and bare PATH_EXT_RE tokens (no
// line number) -- since a plain-prose citation uses both forms interchangeably. Fabricated
// CREATE targets are deliberately excluded (extractCreateModeTargets) for the same reason
// checkDraft excludes them: a path that doesn't exist YET is the normal, correct shape for
// a create claim, not fabrication.
function preValidateCitedPaths(draftText, repoRoot, extraRoots = [], gitRef) {
  const failures = [];
  const createModeTargets = extractCreateModeTargets(draftText);

  const lineCitations = [...new Set((draftText.match(FILE_LINE_CITATION_RE) || []).filter((t) => !t.includes('://')))];
  const barePaths = extractFilePaths(draftText.replace(WEB_ADDRESS_RE, ' '));
  const seenPaths = new Set();

  for (const token of lineCitations) {
    const lastColon = token.lastIndexOf(':');
    const claimedPath = token.slice(0, lastColon);
    const claimedLine = parseInt(token.slice(lastColon + 1), 10);
    seenPaths.add(claimedPath);
    if (createModeTargets.has(claimedPath)) continue;
    const { resolvedPath } = resolveAgainstRepoDetailed(repoRoot, claimedPath, extraRoots, gitRef);
    if (!resolvedPath) {
      failures.push(`fabricated path: ${token}`);
      continue;
    }
    let lineCount;
    try {
      lineCount = fs.readFileSync(resolvedPath, 'utf8').split('\n').length;
    } catch {
      failures.push(`fabricated path: ${token}`);
      continue;
    }
    if (!Number.isInteger(claimedLine) || claimedLine < 1 || claimedLine > lineCount) {
      failures.push(`line number out of range: ${token} (file has ${lineCount} lines)`);
    }
  }

  const productNameSkips = [];
  for (const claimedPath of barePaths) {
    if (seenPaths.has(claimedPath) || createModeTargets.has(claimedPath)) continue;
    // Product-name gate: a bare token with no directory separator and no :NN suffix whose basename is a
    // listed product name is skipped only when no file of that name exists in the repo. A walk result of
    // 'unknown' is treated as existing, so it is never skipped.
    const hasDirOrLine = claimedPath.includes('/') || claimedPath.includes('\\') || /:\d+$/.test(claimedPath);
    if (!hasDirOrLine && KNOWN_PRODUCT_NAMES.has(claimedPath.split(/[\\/]/).pop().toLowerCase())) {
      if (findBasenameInRepo(claimedPath, repoRoot, extraRoots) === false) {
        productNameSkips.push({ token: claimedPath, basename: claimedPath.toLowerCase(), reason: 'product-name:no-repo-file' });
        continue;
      }
    }
    const { resolvedPath } = resolveAgainstRepoDetailed(repoRoot, claimedPath, extraRoots, gitRef);
    if (!resolvedPath) failures.push(`fabricated path: ${claimedPath}`);
  }

  return { valid: failures.length === 0, failures, productNameSkips };
}

// Hard pre-flight citation gate (2026-09-16): validates every file path a draft
// cites -- both "path.ext:NN" line citations and bare path tokens, same two shapes
// preValidateCitedPaths above distinguishes -- against the harnessFiles checklist
// (task.promptContext.harnessFiles): the exact {path, content, root?} file list the
// harness-search pre-filter actually handed the implement prompt (runHarnessSearch,
// src/lib/harness-search.js). A citation of a file the pre-filter never listed is
// by definition ungrounded -- the model never saw that file -- REGARDLESS of whether
// the file happens to exist on disk, which is the deliberate difference from both
// existing gates: missingFileCheck (draft-file-guard.js) asks "does this exist on
// disk?" (and only for candidateFulfillment sources), preValidateCitedPaths asks the
// same disk question at REVIEW time (and only for project_search/arch_import). This
// gate asks the question the contrast task's only repeated, contrast-confirmed
// failure actually is: "did the model see this file at all?" -- keyed on the
// in-memory checklist instead of a re-grep of the repo, so it fires for every source
// whose prompt carried a file list, cheaply, before the implement pass is scored.
//
// For "path:NN" citations on a checklist file, the line number is additionally
// checked against the LINE COUNT OF THE CONTENT THE MODEL WAS GIVEN (entry.content
// is the budget-windowed slice handed the prompt -- a citation past that window is
// ungrounded exactly like a file it never listed, since the model only "saw" the
// window).
//
// Shape: (draftText, harnessFiles) -> { valid: boolean,
//   failures: Array<{path, line?, reason}> } where reason is one of
//   'not_in_harness_files' | 'line_out_of_range'. Create-mode targets are excluded
//   via extractCreateModeTargets (a not-yet-real proposed file is the normal,
//   correct shape of a create claim, same exemption preValidateCitedPaths applies).
// An empty/missing checklist returns {valid:true, failures:[]} -- no checklist means
// nothing to gate against (harness-search was skipped, or the source carries no
// file list), NOT a rejection.
function checkCitationsAgainstHarnessFiles(draftText, harnessFiles) {
  if (typeof draftText !== 'string' || draftText.length === 0) return { valid: true, failures: [] };
  if (!Array.isArray(harnessFiles) || harnessFiles.length === 0) return { valid: true, failures: [] };

  const failures = [];
  const createModeTargets = extractCreateModeTargets(draftText);
  const byPath = new Map();
  for (const f of harnessFiles) {
    if (f && typeof f.path === 'string' && !byPath.has(f.path)) byPath.set(f.path, f);
  }

  // Basename fallback (only when the basename is UNIQUE in the checklist): the
  // model may cite `app.py` for a checklist entry whose path is
  // `python/dashboard/app.py` -- same imprecise-citation shape resolveAgainstRepo
  // already tolerates via findByBasename. Ambiguous basenames must not match.
  const basenames = new Map();
  for (const p of byPath.keys()) {
    const base = p.split('/').pop();
    const list = basenames.get(base) || [];
    list.push(p);
    basenames.set(base, list);
  }
  function resolveChecklistPath(claimedPath) {
    if (byPath.has(claimedPath)) return byPath.get(claimedPath);
    const base = claimedPath.split('/').pop();
    const cands = basenames.get(base) || [];
    if (cands.length === 1) return byPath.get(cands[0]);
    return undefined;
  }

  const lineCitations = [...new Set((draftText.match(FILE_LINE_CITATION_RE) || []).filter((t) => !t.includes('://')))];
  const seenPaths = new Set();
  for (const token of lineCitations) {
    const lastColon = token.lastIndexOf(':');
    const claimedPath = token.slice(0, lastColon);
    const claimedLine = parseInt(token.slice(lastColon + 1), 10);
    seenPaths.add(claimedPath);
    if (createModeTargets.has(claimedPath)) continue;
    const entry = resolveChecklistPath(claimedPath);
    if (!entry) {
      failures.push({ path: claimedPath, line: claimedLine, reason: 'not_in_harness_files' });
      continue;
    }
    const lineCount = String(entry.content == null ? '' : entry.content).split('\n').length;
    if (!Number.isInteger(claimedLine) || claimedLine < 1 || claimedLine > lineCount) {
      failures.push({ path: claimedPath, line: claimedLine, lineCount, reason: 'line_out_of_range' });
    }
  }

  for (const claimedPath of extractFilePaths(draftText)) {
    if (seenPaths.has(claimedPath) || createModeTargets.has(claimedPath)) continue;
    if (!resolveChecklistPath(claimedPath)) failures.push({ path: claimedPath, reason: 'not_in_harness_files' });
  }

  return { valid: failures.length === 0, failures };
}

// A fileCheck is a create target when its path is a create-mode target, or when it is missing and a split piece says it creates it.
function isCreateTarget(f, createModeTargets, splitCreateTargets) {
  return createModeTargets.has(f.claimedPath) || (!f.exists && splitCreateTargets.has(normalizeSplitPath(f.claimedPath)));
}

// The grounding text for the gate: an adhoc task's own rawText (resolveGrounding) and nothing else. A generated adhoc-domain task (project search,
// audit, arch import) has no rawText: it is checked against sourceText, the material gathered for the drafter; from 2026-12-28 to the repair each of
// those was refused here before any vote. Returns { content, source }, or { blocked: true, source } when an adhoc task has neither text -- the caller
// turns that into a block naming the source.
function resolveGateGrounding(task, sourceText) {
  const isAdhoc = !!task && typeof task === 'object' && (task.kind === 'adhoc' || task.domain === 'adhoc');
  const missing = { blocked: true, source: 'promptContext.rawText' };
  try {
    const g = resolveGrounding(task);
    if (typeof g.content === 'string' && g.content.trim() !== '') return { content: g.content, source: g.source };
    missing.source = g.source;
  } catch (err) {
    if (!isAdhoc) return { content: sourceText || '', source: 'sourceText' };
    missing.reason = err.message;
  }
  return typeof sourceText === 'string' && sourceText.trim() !== '' ? { content: sourceText, source: 'sourceText' } : missing;
}

// Counter of grounding-gate rejections, keyed by the ungrounded field name.
const groundingGateRejectCounts = new Map();

// Records each ungrounded-field rejection: bumps the per-field counter and appends a
// grounding-gate-reject event (task id, field, allowed alias list) to the task history.
function recordGroundingGateRejects(task, allowedAliases, flags) {
  for (const flag of flags) {
    if (!flag || flag.type !== 'ungrounded-field') continue;
    const field = flag.citedValue == null ? '(grounding source)' : flag.citedValue;
    groundingGateRejectCounts.set(field, (groundingGateRejectCounts.get(field) || 0) + 1);
    if (task && typeof task === 'object') {
      try {
        appendHistoryEvent(task, 'grounding-gate-reject', JSON.stringify({ taskId: task.id, field, allowedAliases }));
      } catch (err) {
        console.error('[fact-checker] could not record the grounding-gate-reject history event:', err?.message ?? String(err));
      }
    }
  }
  return flags;
}

// Returns a flat list of flags Claude's review pass should look at first. An empty
// list means "nothing suspicious found by this cheap pass" -- it does NOT mean the
// draft is correct. `sourceText` (optional) is the material the local model was actually given for
// this task; when provided, the grounded-value check runs against it.
function checkDraft(draftText, repoRoot, sourceText, extraRoots = [], ref, task, options = {}) {
  const rawFileChecks = checkFilePaths(draftText, repoRoot, extraRoots, ref);
  const relationshipChecks = checkRelationships(draftText, repoRoot, extraRoots);
  const blastRadiusFlag = checkBlastRadiusBias(draftText);
  const newlyDeclared = extractNewlyDeclaredIdentifiers(draftText);
  const gate = resolveGateGrounding(task, sourceText);
  const allowedAliasList = task && typeof task === 'object' && Array.isArray(task.draftAttempts) ? allowedExitAliases(task.draftAttempts) : [];
  const allowedExitNames = new Set(allowedAliasList.map((a) => a.split('=')[0]));
  const groundedFlags = recordGroundingGateRejects(task, allowedAliasList, gate.blocked
    ? [{ type: 'ungrounded-field', detail: `ungrounded-field: grounding source is missing or empty (checked against ${gate.source})${gate.reason ? ` [${gate.reason}]` : ''}`, citedValue: null, groundingSource: null, groundingExcerpt: '' }]
    : checkGroundedValues(draftText, gate.content, repoRoot, ref, newlyDeclared, recordedPrintMarkersForGate(task), gate.source === 'sourceText' ? undefined : gate.source, { groundingFailed: options.groundingFailed === true, allowedExitNames }));
  const { unconfirmedCitations, warnings: symbolWarnings } = checkFileLineCitations(draftText, sourceText, repoRoot, extraRoots, ref);
  let cleanedText = draftText;
  let strippedFileLineCitations = [];
  if (unconfirmedCitations.length > 0) {
    const removedSet = new Set(unconfirmedCitations.map((l) => l.trim()));
    cleanedText = draftText
      .split('\n')
      .filter((line) => !removedSet.has(line.trim()))
      .join('\n');
    strippedFileLineCitations = unconfirmedCitations;
  }
  const createModeTargets = extractCreateModeTargets(draftText);
  const splitCreateTargets = extractSplitCreateTargets(task);
  const commitChecks = checkCommitClaims(draftText, repoRoot);
  const revertChecks = checkRevertsAPriorFix(draftText, repoRoot);

  // isCreateTarget is stamped onto fileChecks itself (not just used to filter `flags`
  // below) because buildVerdictPrompt (review-task.js) hands the REVIEWER MODEL the raw
  // fileChecks JSON directly, not just the derived flags -- confirmed live 2026-08-20,
  // second incident of the same day: with only `flags` fixed, a create-mode draft still
  // got rejected because the model read the raw `"exists": false` entry itself and
  // (correctly, per its own instructions at the time) treated it as fabrication evidence,
  // unaware that suppression already happened one layer up. The field name doubles as the
  // reviewer-prompt's own explanation for why this particular exists:false isn't suspicious.
  const fileChecks = rawFileChecks.map((f) => (
    isCreateTarget(f, createModeTargets, splitCreateTargets) ? { ...f, isCreateTarget: true } : f
  ));

  const flags = [];
  for (const f of fileChecks) {
    // A create mode's own target not existing yet is the normal, correct case, not
    // fabrication -- see extractCreateModeTargets' own header for the live incident this
    // fixes. Still recorded in fileChecks (now flagged isCreateTarget) for transparency;
    // only the flag derived from it is suppressed.
    // Step 2 of 4: an absolute path outside the repo that is on disk is not missing; the
    // resolver only looks inside repoRoot, so it would otherwise be flagged falsely.
    const { isAbsoluteOutsideRepo, isPresentOnDisk } = require('./outside-repo-path.js');
    const existsOutsideRepo = isAbsoluteOutsideRepo(f.claimedPath, repoRoot) && isPresentOnDisk(f.claimedPath);
    if (!f.exists && !f.isCreateTarget && !existsOutsideRepo) {
      flags.push({ type: 'missing-file', detail: f.claimedPath });
    } else if (f.exists && f.resolvedVia && f.resolvedVia !== 'exact') {
      // The file IS real -- it was just cited with a missing/wrong directory prefix
      // (e.g. `app.py` for `server/app.py`). Informational only: this flag type is NOT a
      // reject driver (review-task.js), and buildVerdictPrompt tells the reviewer so.
      const rel = path.relative(repoRoot, f.resolvedPath).replace(/\\/g, '/');
      flags.push({ type: 'imprecise-file-path', detail: `${f.claimedPath} -> ${rel}` });
    }
  }
  for (const r of relationshipChecks) {
    if (r.checked && !r.found) {
      flags.push({ type: 'unconfirmed-relationship', detail: `"${r.from}" does not appear to reference "${r.to}"` });
    }
  }
  for (const c of commitChecks) {
    // exists === false only (not null) -- git itself confirmed this hash is not a real
    // object in this repo's history, not just "couldn't check" (missing repo/git, see
    // checkCommitClaims' own comment). A drafter claiming specific work was "already done
    // in commit X" is exactly the same checkable-but-unchecked-claim shape a missing-file
    // reference already catches; this closes the gap for the same fabrication pattern
    // aimed at a commit hash instead of a path.
    if (c.exists === false) flags.push({ type: 'fabricated-commit-reference', detail: c.claimedHash });
  }
  if (blastRadiusFlag) {
    flags.push({ type: 'unscoped-heavy-change', detail: blastRadiusFlag.note });
  }
  flags.push(...groundedFlags);
  flags.push(...revertChecks);

  return { flags, fileChecks, relationshipChecks, blastRadiusFlag, groundedFlags, commitChecks, revertChecks, cleanedText, strippedFileLineCitations, symbolWarnings };
}

// "Already done" claim check (2026-09-08, decomposed from adhoc-brain-dump-bd-1789456618325):
// drafts have claimed work was "already in place" / "already inserted" with no verification --
// the exact fabrication shape checkCommitClaims already catches for commit hashes, but for
// file/function/token claims inside a note. Same contract as the other checks here:
// deterministic prose extraction (PATH_EXT_RE / CLAIM_FN_RE), verification against the LIVE
// repo via resolveAgainstRepoDetailed (never a hand-rolled existsOnly guess), fail-open on
// environment errors (read failure => found:false with an error note, never a throw), and a
// per-claim object so a caller can render found:false entries as "unverified, needs check"
// instead of trusting the prose.
const COMPLETION_CLAIM_RE = /\balready\s+(?:in\s+place|inserted|implemented|fixed|added|exists|landed|present)\b/gi;
const NEGATION_LOOKBACK = 24;
const NEGATION_WORD_RE = /\b(?:not|never|no\s+longer|yet\s+to)\b|n't/i;
const completionClaimDismissals = { negated: 0, lastSample: [] };

// True when the ~24 characters before a claim contain a negation word. The window is clipped
// at the nearest sentence boundary so a negation in an earlier sentence never suppresses a
// genuine claim (e.g. "Nothing is yet to do here. Already added ...").
function isNegatedCompletionClaim(text, matchIndex) {
  const before = text.slice(Math.max(0, matchIndex - NEGATION_LOOKBACK), matchIndex);
  let cut = -1;
  for (const ch of ['.', ';', '!', '?', '\n']) cut = Math.max(cut, before.lastIndexOf(ch));
  const clause = cut === -1 ? before : before.slice(cut + 1);
  return NEGATION_WORD_RE.test(clause);
}

function getCompletionClaimDismissals() {
  return { negated: completionClaimDismissals.negated, lastSample: completionClaimDismissals.lastSample.map((s) => ({ ...s })) };
}
const CLAIM_FN_RE = /\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
const CLAIM_BACKTICK_RE = /`([^`\n]+)`/g;

function checkCompletionClaimsInNote(noteText, repoRoot) {
  const text = noteText || '';
  const results = [];
  for (const m of text.matchAll(COMPLETION_CLAIM_RE)) {
    if (isNegatedCompletionClaim(text, m.index)) {
      completionClaimDismissals.negated += 1;
      completionClaimDismissals.lastSample.push({
        at: new Date().toISOString(),
        phrase: m[0],
        reason: 'negated',
        excerpt: text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40),
      });
      if (completionClaimDismissals.lastSample.length > 20) completionClaimDismissals.lastSample.shift();
      continue;
    }
    // Verify against the sentence(s) around the claim, not the whole note -- a stray path
    // or function name far away is not part of this claim (same locality rule as the
    // heavy-change/scope-adjacency heuristic).
    const start = Math.max(0, m.index - 120);
    const end = Math.min(text.length, m.index + m[0].length + 160);
    const window = text.slice(start, end);

    const fileMatch = window.match(PATH_EXT_RE);
    const file = fileMatch ? fileMatch[0] : null;
    const fnMatch = CLAIM_FN_RE.exec(window);
    const functionName = fnMatch ? fnMatch[1] : null;
    // Token = a backticked span in the claim that is not itself the claimed file or the
    // claimed function name (e.g. "`retryCount` is already inserted in src/foo.js").
    let claimedToken = null;
    for (const bt of window.matchAll(CLAIM_BACKTICK_RE)) {
      const cand = bt[1].trim();
      if (!cand || cand === file || cand === functionName) continue;
      if (file && (file === cand || file.indexOf(cand) !== -1 || cand.indexOf(file) !== -1)) continue;
      if (!/\.[a-z]{2,4}$/i.test(cand)) claimedToken = cand;
    }

    const candidate = { file, functionName, claimedToken, verdict: 'unchecked', symbol: null, line: null, found: false, evidence: '' };
    if (!file && !functionName && !claimedToken) {
      candidate.evidence = 'no file, function, or token extractable from the claim -- cannot verify';
      results.push(candidate);
      continue;
    }
    if (!file) {
      candidate.evidence = `no file path in the claim, so ${functionName ? 'function' : 'token'} '${functionName || claimedToken}' cannot be verified`;
      results.push(candidate);
      continue;
    }
    const { resolvedPath } = resolveAgainstRepoDetailed(repoRoot, file);
    if (!resolvedPath) {
      candidate.verdict = 'false';
      candidate.evidence = `file not found: ${file}`;
      results.push(candidate);
      continue;
    }
    let content;
    try {
      content = fs.readFileSync(resolvedPath, 'utf8');
    } catch (e) {
      // Fail-open: an environment/read problem is not evidence the claim is false --
      // same treatment as checkCommitClaims' "unknown" for a missing git repo.
      candidate.evidence = `error reading ${resolvedPath}: ${e.message}`;
      results.push(candidate);
      continue;
    }
    const lineAt = (idx) => content.slice(0, idx).split('\n').length;
    if (!functionName && !claimedToken) {
      // File-existence alone names no symbol, so per the verdict contract this is unchecked, not true.
      candidate.verdict = 'unchecked';
      candidate.found = false;
      candidate.evidence = `file ${file} exists (resolved: ${path.relative(repoRoot, resolvedPath) || path.basename(resolvedPath)})`;
      results.push(candidate);
      continue;
    }
    const parts = [];
    let ok = true;
    if (functionName) {
      const esc = functionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const idx = content.search(new RegExp(`(?:function\\s+${esc}\\s*\\(|${esc}\\s*=\\s*(?:async\\s+)?(?:\\(|function))`));
      if (idx === -1) {
        ok = false;
        parts.push(`function '${functionName}' not found in ${file}`);
      } else {
        candidate.symbol = functionName;
        candidate.line = lineAt(idx);
        parts.push(`function '${functionName}' confirmed at ${file}:${lineAt(idx)}`);
      }
    }
    if (claimedToken) {
      const tidx = content.indexOf(claimedToken);
      if (tidx === -1) {
        ok = false;
        parts.push(`token '${claimedToken}' not found in ${file}`);
      } else {
        if (candidate.line == null) {
          candidate.symbol = claimedToken;
          candidate.line = lineAt(tidx);
        }
        parts.push(`token '${claimedToken}' confirmed at ${file}:${lineAt(tidx)}`);
      }
    }
    candidate.verdict = ok ? 'true' : 'false';
    candidate.found = candidate.verdict === 'true';
    candidate.evidence = parts.join('; ');
    results.push(candidate);
  }
  return results;
}

module.exports = {
  groundingGateRejectCounts,
  extractCreateModeTargets,
  isCreateTarget,
  stripVendoredDiffSections,
  urlsOnlyInAddedTestFiles,
  extractEnvReadIdentifiers,
  fieldsOnlyInAddedTestFiles,
  extractNewlyDeclaredIdentifiers,
  checkDraft,
  checkFilePaths,
  checkRelationships,
  checkBlastRadiusBias,
  checkGroundedValues,
  extractRecordedPrintMarkers,
  nodePrintedLabels,
  recordedPrintMarkersForGate,
  checkFileLineCitations,
  preValidateCitedPaths,
  KNOWN_PRODUCT_NAMES,
  checkCitationsAgainstHarnessFiles,
  checkCommitClaims,
  checkRevertsAPriorFix,
  checkCompletionClaimsInNote,
  getCompletionClaimDismissals,
  extractFilePaths,
  extractCreateModeTargets,
  extractDiffCreateTargets,
  extractSplitCreateTargets,
  extractClaimedRelationships,
  extractClaimedCommits,
  resolveAgainstRepo,
  resolveAgainstRepoDetailed,
  findByBasename,
  grepLiteralInRepoDetail,
};

if (require.main === module) {
  const [, , draftPath, repoRoot, sourcePath] = process.argv;
  if (!draftPath || !repoRoot) {
    console.error('usage: node fact-checker.js <draft.txt> <repoRoot> [sourceText.txt]');
    process.exit(1);
  }
  const draftText = fs.readFileSync(draftPath, 'utf8');
  const sourceText = sourcePath && fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath, 'utf8') : undefined;
  // Best-effort: grepAllowedDirs comes from AGENT_MANAGER_REPO_ROOT's config, which should
  // always be set when this runs as part of the real pipeline (review-runner.ps1 requires
  // it already) -- but this script is also useful as a standalone CLI against an arbitrary
  // repoRoot, so a missing/misconfigured env var degrades to the old repoRoot-only
  // behavior instead of crashing the fact-check (and, transitively, the whole review pass).
  let extraRoots = [];
  try {
    extraRoots = require('./config.js').getConfig().grepAllowedDirs;
  } catch {
    /* no AGENT_MANAGER_REPO_ROOT in this context -- fall back to repoRoot-only resolution */
  }
  console.log(JSON.stringify(checkDraft(draftText, repoRoot, sourceText, extraRoots), null, 2));
}
