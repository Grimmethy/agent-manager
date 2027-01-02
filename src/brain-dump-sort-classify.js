'use strict';

// Classification helpers for the `brain_dump_sort` source, extracted from apply-group-a.js
// (2026-09-03) so task-sources.js can reference the validator at registration time without
// a task-sources.js <-> apply-group-a.js require cycle -- the same modularization lesson
// review-task.js's EMPTY_APPROVAL dedup already learned. apply-group-a.js re-exports every
// name here so its existing require()rs and tests are unchanged.
//
// The source now uses a DETERMINISTIC review (see review-task.js's deterministicReview
// branch): the LLM majority vote was rejecting valid classifications on folder/filename
// nitpicks its own guidance explicitly forbade -- confirmed live, 8 permanently-blocked
// tasks, one reject literally quoting the review guidance back as its reason. parse +
// validate + a tracked-label check is the whole gate now.

const fs = require('fs');
const path = require('path');
const { parseJsonMaybeFenced } = require('./json-fence.js');

// The ONLY valid top-level folders for a filed note, besides a registered project label
// (which becomes its own top-level folder on first use). Machine-written dirs
// ("Agent Manager Reports/", "Model Benchmarks/", "OrnithDebug/") are deliberately NOT
// here -- the classifier never targets them and renaming them would ripple into
// system-report.js / reasoning-bench.js / app.py's _reports_root/_second_brain_bench_dir.
// Kept in sync with scripts/migrate-second-brain-taxonomy.js and fed into
// brainDumpSortPlanPrompt so the prompt and this validator never drift.
const CANONICAL_TOP_LEVEL = ['Projects', 'Journal', 'References', 'Ideas', 'Research', 'Characters', 'StoryImages'];

// A local model routinely writes the literal string "null" / "none" / "n/a" / "" for a
// field that should be a JSON null. Treat all of those as absent.
function nullishString(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s && !['null', 'none', 'n/a', 'na', 'nil', 'undefined'].includes(s.toLowerCase()) ? s : null;
}

// Bare, undifferentiated filenames that give no hint what the note is actually about --
// confirmed live 2026-08-16: the local model filed a real note under plain "ideas.md",
// indistinguishable at a glance from any other idea ever captured. Checked against the
// FINAL path segment's stem only (no extension) -- a folder named "Ideas/" is fine (that's
// a category), a FILE named "ideas.md" is not (that's the note's own name doing zero work).
const GENERIC_FILENAME_BLOCKLIST = new Set([
  'ideas', 'idea', 'notes', 'note', 'misc', 'miscellaneous', 'stuff', 'todo', 'todos',
  'random', 'general', 'other', 'things', 'inbox', 'info', 'information', 'data', 'new',
  'untitled', 'temp', 'draft', 'journal', 'log',
]);

// Tags (2026-10-17): the implement prompt's schema example used to be `["short", "lowercase", "keywords"]`, and the 8B on the RX 580 copied it verbatim
// in 6 of 20 notes (the 27B: 1 of 143), leaving those notes with no usable tags -- and the tags also feed the related-note derivation in
// apply-group-a-brain-dump.js. Placeholder / template tags are dropped, and a note left with none gets keywords taken from its own file name.
const PLACEHOLDER_TAG_WORDS = new Set(['short', 'lowercase', 'keywords', 'keyword', 'tag', 'tags', 'tag1', 'tag2', 'tag3']);
const TAG_STOPWORDS = new Set(['the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'when', 'not', 'are', 'its', 'md', 'fix', 'note', 'notes']);

function isPlaceholderTag(tag) {
  const t = String(tag).trim().toLowerCase();
  return !t || PLACEHOLDER_TAG_WORDS.has(t) || /^<.*>$/.test(t);
}

function sanitizeTags(tags, secondBrainPath) {
  const real = (Array.isArray(tags) ? tags : []).map(String).filter((t) => !isPlaceholderTag(t));
  if (real.length) return real;
  const stem = String(secondBrainPath || '').split('/').pop().replace(/\.md$/i, '');
  const words = stem.split(/[-_.\s]+/).map((w) => w.toLowerCase()).filter((w) => w.length >= 3 && !TAG_STOPWORDS.has(w));
  return [...new Set(words)].slice(0, 5);
}

// Parses brain_dump_sort's implement-pass output -- a single JSON object, not markdown
// (see prompts.js's brainDumpSortImplementPrompt for the exact schema). Returns null on
// anything unparseable or missing secondBrainPath, rather than throwing -- callers treat
// null as "left as captured, retry next tick," the same non-fatal-skip convention every
// other Group A parser uses. `category` is NOT required (it was written but never read --
// 100% null across every real entry -- so demanding it only ever produced dead entries).
function parseBrainDumpSortResult(implementResponse) {
  const text = (implementResponse || '').trim();
  if (!text) return null;
  let parsed;
  try {
    // parseJsonMaybeFenced, not a bare JSON.parse -- the local model routinely wraps its
    // output in a ```json fence despite the prompt asking for none (confirmed live
    // 2026-07-26, a fully-approved classification stuck 'captured' forever because of it).
    parsed = parseJsonMaybeFenced(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (!parsed.secondBrainPath) return null;
  return {
    // Strip a leading slash -- path.join(secondBrainDir, '/Projects/foo.md') resolves
    // relative on POSIX but an absolute-looking second segment can behave surprisingly on
    // some platforms; normalize here rather than rely on path.join's platform handling.
    secondBrainPath: String(parsed.secondBrainPath).replace(/^[/\\]+/, '').trim(),
    tags: sanitizeTags(parsed.tags, parsed.secondBrainPath),
    actionable: !!parsed.actionable,
    rationale: parsed.rationale ? String(parsed.rationale).trim() : '',
    belongsToProject: nullishString(parsed.belongsToProject),
    requiresResearch: !!parsed.requiresResearch,
    // 2026-08-24 (pipeline hardening): the classifier is shown already-queued task titles
    // and flags a near-duplicate here; null/absent means it saw nothing similar.
    // nullishString: the 27B routinely emits the literal STRING "null" / "none" / "N/A"
    // instead of a JSON null -- confirmed live 2026-09-02, a real function_length_fix bug
    // report held on `possibleDuplicateOf: "null"` treated as a real duplicate title.
    possibleDuplicateOf: nullishString(parsed.possibleDuplicateOf),
    // 2026-09-03 (auto-wikilink on filing): 0-5 existing note basenames this note relates
    // to. Sanitized -- drop any .md suffix and path separators so it can only ever name a
    // basename, never traverse.
    relatedNotes: Array.isArray(parsed.relatedNotes)
      ? parsed.relatedNotes
        .map((n) => String(n).replace(/\.md$/i, '').replace(/[\\/]/g, '').trim())
        .filter(Boolean)
        .slice(0, 5)
      : [],
  };
}

// Case-normalizes the top-level folder segment against the canonical taxonomy / tracked
// project labels (2026-09-05): 6 of 7 blocked brain_dump_sort tasks shared one shape --
// the classifier wrote a lowercase top-level folder ("journal/x.md", "research/y.md",
// "projects/z.md") instead of the required exact-case canonical name, then burned all its
// bounded retries writing the SAME wrong case again (a systematic model bias toward
// lowercase, not a one-off typo -- blind redraft-with-feedback alone could not fix it).
// Casing carries no semantic meaning here (unlike a genuinely wrong folder CHOICE, which
// this deliberately does NOT touch), so silently correcting it before validation is
// strictly safer than rejecting an otherwise-correct classification for a typo review
// would just have to accept on the next attempt anyway. Returns relPath unchanged if its
// top-level segment doesn't case-insensitively match anything (a genuinely wrong folder
// choice is still rejected by validateSecondBrainPath below, unchanged).
function normalizeSecondBrainPathCase(relPath, trackedProjectLabels = []) {
  const segments = String(relPath || '').split(/[\\/]/).filter(Boolean);
  if (segments.length === 0) return relPath;
  const canonical = [...CANONICAL_TOP_LEVEL, ...(Array.isArray(trackedProjectLabels) ? trackedProjectLabels : [])];
  const match = canonical.find((c) => c.toLowerCase() === segments[0].toLowerCase());
  if (match && match !== segments[0]) {
    segments[0] = match;
    return segments.join('/');
  }
  return relPath;
}

// Rejects a proposed secondBrainPath outright (returns a reason string) rather than
// silently accepting it. Checks, all about a name/location actively working against future
// retrieval rather than style preference:
//   1. the path is a bare vault-root file (no folder) -- notes must live in a category.
//   2. the file's own basename is a bare generic word (see blocklist).
//   3. the top-level folder is not one of the canonical folders or a registered project
//      label -- the taxonomy is fixed now, "invent a new top-level folder per entry"
//      defeats the point of a second brain.
//   4. (better error) the top-level folder is a different-case duplicate of an existing one.
// Returns null when the path is fine.
function validateSecondBrainPath(relPath, secondBrainDir, trackedProjectLabels = []) {
  const segments = String(relPath || '').split(/[\\/]/).filter(Boolean);
  if (segments.length === 0) return 'secondBrainPath is empty';
  if (segments.length < 2) {
    return `secondBrainPath "${relPath}" is a bare vault-root file -- file it inside a top-level folder (${CANONICAL_TOP_LEVEL.join(', ')}, or a tracked project label)`;
  }

  const baseName = segments[segments.length - 1];
  const stem = baseName.replace(/\.[^./]+$/, '').toLowerCase().trim();
  if (GENERIC_FILENAME_BLOCKLIST.has(stem)) {
    return `filename "${baseName}" is too generic to find again later -- name it after the actual subject of the note (e.g. "ebay-cross-post-automation.md", not "ideas.md")`;
  }

  // A file named after nothing but a tracked project ("Projects/agent-manager.md") is as unfindable as "ideas.md": every note about that project would
  // want the same name. Seen twice in 24 notes from the RX 580 8B (2026-10-18); the 27B never did it.
  const normName = (s) => String(s).toLowerCase().replace(/[_\s]+/g, '-');
  if ((Array.isArray(trackedProjectLabels) ? trackedProjectLabels : []).some((l) => normName(l) === normName(stem))) {
    return `filename "${baseName}" is just the project name -- name the file after the actual subject of the note (e.g. "apply-task-path-validation.md", not "${baseName}")`;
  }

  const topLevel = segments[0];
  const allowed = new Set([...CANONICAL_TOP_LEVEL, ...(Array.isArray(trackedProjectLabels) ? trackedProjectLabels : [])]);
  // Case-insensitive membership check (2026-09-15): a caller upstream (apply-group-a-
  // brain-dump.js's applyBrainDumpSort) resolves topLevel's case against the REAL on-disk
  // folder name when a tracked project's registry label has drifted from it -- e.g.
  // registry says "TaxHarvest", the real folder is "Taxharvest". Before this, an
  // exact-case Set.has() then rejected that already-correct, disk-verified spelling as
  // "not one of the allowed second-brain folders" (since it matches no entry byte-for-
  // byte), even though it unambiguously refers to the same tracked project -- the exact
  // silent-no-op this whole on-disk-resolution feature was built to close, just moved to
  // a different rejection message instead of actually fixed. The OTHER check just below
  // (different-case duplicate) already does the real, still-exact-case-sensitive job of
  // catching a genuinely ambiguous or wrongly-cased folder that ISN'T the resolved match.
  const allowedLower = new Set([...allowed].map((a) => a.toLowerCase()));
  if (!allowedLower.has(topLevel.toLowerCase())) {
    return `top-level folder "${topLevel}" is not one of the allowed second-brain folders (${[...allowed].join(', ')}) -- file this under the closest existing one`;
  }

  if (secondBrainDir) {
    let existingNames;
    try {
      existingNames = fs.readdirSync(secondBrainDir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith('.'))
        .map((e) => e.name);
    } catch {
      existingNames = [];
    }
    const conflict = existingNames.find((name) => name.toLowerCase() === topLevel.toLowerCase() && name !== topLevel);
    if (conflict) {
      return `top-level folder "${topLevel}" is a different-case duplicate of the existing "${conflict}" -- reuse "${conflict}" exactly`;
    }
  }

  return null;
}

// Does `checkText` show a real, concrete connection to `selfLabel` -- a change verb PLUS a
// subject that's actually about this pipeline? Shared by two call sites in
// deriveBelongsToProject below: the self-project RECOVERY path (classifier left the label
// null/bogus, checked against rawText+rationale, unchanged from before this function was
// extracted) and the self-project ASSERTION guard (classifier explicitly claimed the
// self-label -- checked against rawText ALONE, never the classifier's own rationale, which
// is exactly what a hallucinated claim fabricates to justify itself. Root-caused live
// 2026-09-05: 3 confirmed incidents -- a note about Instagram sticker art, one about
// sand-battery insulation, one titled "Climate finance solutions" -- each got
// `belongsToProject: "agent-manager"` from the classifier with a fabricated rationale
// ("...a feature related to handling drafts...", "...the start_research_on_thermal_batteries
// feature...") inventing a connection that doesn't exist in the note itself).
function hasSelfProjectSignal(checkText, selfLabel) {
  const hasChangeVerb = /\b(add|fix|should|shouldn't|need|needs|make|change|changing|refactor|implement|support|remove|rename|persist|track|wire|handle|prevent|ensure|allow|expose|surface|store|stop|drop|split|guard|race|reset|expand)\b/i.test(checkText);
  const selfSubject = (selfLabel && checkText.toLowerCase().includes(selfLabel.toLowerCase()))
    || /\b(pipeline|dashboard|brain[- ]?dump|second[- ]?brain|worker|queue|review|apply|task[- ]?source|draft(?:ing)?|adhoc|prompt|classifier|coordinat|watchdog|reject-retry)\b/i.test(checkText);
  return hasChangeVerb && selfSubject;
}

// A note proposing an entirely NEW standalone product/plugin is not a change to an existing
// project even if that project's name appears in it. Restored from commit 7f13f23 (dropped
// when the self-recovery path was reworked). Used as a guard term on the self-recovery if.
function standaloneNewNote(text) {
  return /\bplugin\b/i.test(text) && /\b(build|new|standalone|separate|create a|spin ?up|its own)\b/i.test(text);
}

// Recovers `belongsToProject` when the classifier left it null (or set a label that isn't
// tracked) for a note that is plainly a concrete change to this pipeline's own codebase --
// the dominant failure of the blocked backlog. Returns { belongsToProject, actionable }
// with both possibly rewritten. Deterministic, not a prompt tweak the 27B keeps ignoring.
// A machine-raised finding that asks a human to CONFIRM or CHECK something ("worth a quick
// grep of core.ts to confirm", "not visible in the diff", "worth confirming the two
// processes use disjoint subdirectories") is an investigation prompt, not a scoped code
// change. Queued as a derived task it can only yield documentation, which the pipeline then
// rejects as "not a real implementation" and retries (2026-09-19, PF-Client-Portal: 22
// minutes of reasoning-lane time on a finding whose answer lived in another repo). File it
// as a note instead. Deliberately narrow: hedged-verification phrasing only.
const INVESTIGATION_RE = new RegExp([
  String.raw`\bworth (?:a )?(?:quick )?(?:grep|look|confirm\w*|check\w*|verif\w*|noting|a note)\b`,
  String.raw`\b(?:confirm|verify|check)(?:ing)? (?:that|whether|if)\b`,
  String.raw`\bnot (?:visible|shown|included) in (?:the |this )?(?:shown )?diff\b`,
  String.raw`\bcannot be (?:completed|verified|confirmed) against\b`,
  String.raw`^\s*(?:verify|confirm|investigate)\b`,
].join('|'), 'i');

function isInvestigationFinding(rawText) {
  return INVESTIGATION_RE.test(String(rawText || ''));
}

// Name tokens that identify a tracked project without being generic words every project label shares ("agent", "manager", "plugin", ...).
const GENERIC_LABEL_TOKENS = new Set(['agent', 'manager', 'plugin', 'plugins', 'project', 'client', 'portal', 'research', 'forge', 'app', 'the']);
function distinctiveLabelTokens(label) {
  return String(label).split(/[^A-Za-z0-9]+/).filter(Boolean)
    .flatMap((w) => w.split(/(?<=[a-z])(?=[A-Z])/))
    .map((w) => w.toLowerCase())
    .filter((w) => w.length >= 3 && !GENERIC_LABEL_TOKENS.has(w));
}

function deriveBelongsToProject(parsed, promptContext = {}) {
  const trackedLabels = Array.isArray(promptContext.projectLabels) ? promptContext.projectLabels : [];
  const rawLabel = nullishString(parsed.belongsToProject);
  const actionable = !!parsed.actionable;
  const rawText = String(promptContext.rawText || '');
  const text = `${rawText}\n${parsed.rationale || ''}`;
  const selfLabel = promptContext.selfProjectLabel;

  // A note that is a NEW standalone product/plugin, or a pure creative/worldbuilding
  // concept, is Second Brain content -- never a code task, even if the classifier assigned
  // it a project. Confirmed live 2026-09-02: "New Plugin > World Simulator" and "Character
  // concept > Hooble and the Dragon" both got routed to agent-manager as adhoc tasks.
  const isNoteNotTask =
    /^\s*(new\s+plugin\b|character(?:\s+concept)?\b|story\b|world[- ]?sim|worldbuilding\b|lore\b|\bnpc\b)/i.test(rawText)
    || (/\bplugin\b/i.test(text) && /\b(new|standalone|separate|build a|create a|spin ?up|its own)\b/i.test(text));
  if (isNoteNotTask) return { belongsToProject: null, actionable: false };

  // Already a real tracked label -- trust it, EXCEPT when it's the pipeline's OWN self-label
  // and the note's own rawText shows no real connection to it (see hasSelfProjectSignal's
  // header) -- the exact self-attribution bias that produced 3 confirmed fabricated-feature
  // incidents live. An explicit claim about a DIFFERENT tracked project is unaffected; the
  // evidenced bias is specifically "a model running inside its own pipeline defaults to
  // 'this must be about me' when confused by off-topic content."
  if (rawLabel && trackedLabels.includes(rawLabel)) {
    if (rawLabel === selfLabel && !hasSelfProjectSignal(rawText, selfLabel)) {
      return { belongsToProject: null, actionable: false };
    }
    return { belongsToProject: rawLabel, actionable };
  }

  // The classifier's label is bogus/null but the note's LEADING text (a breadcrumb or
  // first sentence, first ~90 chars) explicitly names exactly one OTHER tracked project --
  // route there rather than self-recovering. Confirmed live: "PromptForge SB Originated
  // Characters don't retain details..." self-recovered to agent-manager on the word "SB".
  // Head-scoped so a passing body mention ("...while the pipeline was pointed at PromptForge")
  // does NOT hijack the routing.
  const head = rawText.slice(0, 90);
  const named = [...new Set(trackedLabels.filter((l) =>
    l !== selfLabel && new RegExp(`\\b${l.replace(/-/g, '[- ]?')}\\b`, 'i').test(head)))];
  if (named.length === 1) {
    return { belongsToProject: named[0], actionable: true };
  }

  // The model named a project that is NOT tracked (its own invention) and the head check above found nothing: before falling back to the
  // self-project recovery below, look for exactly one OTHER tracked project whose distinctive name token appears anywhere in the note.
  // Live 2026-10-17: a note about automating a credit / private-debt Google Sheet dashboard got the invented label
  // "agent-manager-plugin-research", then self-recovered to agent-manager on the word "dashboard"; the 27B routed it to credit-manager-plugin.
  if (rawLabel && !trackedLabels.includes(rawLabel)) {
    const evidenced = trackedLabels.filter((l) => l !== selfLabel && distinctiveLabelTokens(l).some((tok) => new RegExp(`\\b${tok}\\b`, 'i').test(rawText)));
    const unique = [...new Set(evidenced)];
    if (unique.length === 1) return { belongsToProject: unique[0], actionable: true };
  }

  // Self-project recovery for a concrete change to this pipeline itself.
  if (selfLabel && !parsed.requiresResearch && hasSelfProjectSignal(text, selfLabel) && !standaloneNewNote(text)) {
    return { belongsToProject: selfLabel, actionable: true };
  }

  // No recovery -- return whatever the model said (a bogus label is caught by
  // reviewBrainDumpSort and retried with the valid list as feedback).
  return { belongsToProject: rawLabel, actionable };
}

// The entire review gate for brain_dump_sort. { ok:true } | { ok:false, reason }. A false
// result blocks at review with `reason` -> reject-retry-check folds it into the next
// draft's prompt (an INFORMED retry, not a dead end).
function reviewBrainDumpSort(task, { secondBrainDir, trackedProjectLabels = [] } = {}) {
  const parsed = parseBrainDumpSortResult(task && task.implementResponse);
  if (!parsed) {
    return { ok: false, reason: 'classification is not a valid JSON object with a secondBrainPath field (no fences, no prose, no truncation)' };
  }
  parsed.secondBrainPath = normalizeSecondBrainPathCase(parsed.secondBrainPath, trackedProjectLabels);
  const namingError = validateSecondBrainPath(parsed.secondBrainPath, secondBrainDir, trackedProjectLabels);
  if (namingError) {
    return { ok: false, reason: `secondBrainPath "${parsed.secondBrainPath}": ${namingError}` };
  }
  if (task.promptContext) {
    const derived = deriveBelongsToProject(parsed, task.promptContext);
    parsed.belongsToProject = derived.belongsToProject;
    parsed.actionable = derived.actionable;
  }
  // Auto-correct a CANONICAL_TOP_LEVEL folder name mistakenly used as a belongsToProject
  // value (2026-09-11, brain-dump bd-1788967398266): secondBrainPath's folder vocabulary
  // and belongsToProject's tracked-label vocabulary are DIFFERENT taxonomies, but the
  // prompt lists them in the same neighborhood ("Projects" is both a valid top-level
  // folder AND, confusingly, adjacent to "(a tracked project label)" in that same list --
  // see prompt-planning.js's own folder enumeration). qwen2.5:3b conflated them 3 retries
  // in a row with zero progress -- "use one exactly, or null" below never told it WHICH
  // taxonomy was wrong, so it just re-output the same folder name every time. Coerce
  // before the tracked-label check rather than reject-and-retry a mistake this cheap to
  // fix deterministically -- the model already answered "no specific tracked project", it
  // just used the wrong vocabulary to say so.
  if (parsed.belongsToProject && CANONICAL_TOP_LEVEL.some((f) => f.toLowerCase() === String(parsed.belongsToProject).toLowerCase())) {
    parsed.belongsToProject = null;
  }
  if (parsed.belongsToProject && !trackedProjectLabels.includes(parsed.belongsToProject)) {
    return {
      ok: false,
      reason: `belongsToProject "${parsed.belongsToProject}" is not a tracked project label (valid: ${trackedProjectLabels.join(', ') || 'none'}) -- use one exactly, or null`,
    };
  }
  return { ok: true };
}

module.exports = {
  CANONICAL_TOP_LEVEL,
  GENERIC_FILENAME_BLOCKLIST,
  parseBrainDumpSortResult,
  sanitizeTags,
  validateSecondBrainPath,
  normalizeSecondBrainPathCase,
  deriveBelongsToProject,
  isInvestigationFinding,
  reviewBrainDumpSort,
};
