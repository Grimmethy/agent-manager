'use strict';

// Substance gate for an adhoc task's produced diff (2026-09-02). Root-caused live via
// three needs-clarification tasks (job-list grouping, second-brain recurring source,
// mobile-access): faced with a substantial multi-file feature, the local model produces a
// plausible-looking TOKEN GESTURE that isn't the work asked for -- an ADR instead of the
// UI code, a dead unused stub function in an unrelated file, or it deletes a core file it
// was never asked to touch -- and the drafting tiers stamp that as
// `adhocResolution: 'implemented'` because their quality bar only checks "valid diff,
// applies cleanly, non-empty" and never "is this actually the change?".
//
// Five deterministic checks (1-3 original, 4-5 added 2026-09-04). Used by:
//   - adhoc-harness-draft.js (tier 1): a hit -> decline, fall through to the agentic tiers.
//   - local-agentic-draft.js (tier 2): a hit -> decline, fall through to tier 3.
//   - agentic-draft-common.js resolveAgenticDraft (tier 3 implemented branch): a hit ->
//     retryable block carrying pointed feedback, instead of a wasted review round-trip.
//
// 2026-09-04 (corpus investigation of 96 historically-stuck adhoc tasks): this file's own
// substance check only ever ran for `resolution === 'implemented'` with a non-empty diff --
// a `no-changes-needed` resolution (empty diff, by definition) sailed past it entirely, and
// a FALSE-but-checkable completion claim inside an `implemented` diff's own summary (a test
// count, a "created file X") was never cross-checked against the diff either. Both shapes
// accounted for ~43% of the historically-stuck corpus, caught only after a full review
// round-trip (sometimes several). `adhocNoChangesClaimProblem` (below) is the
// `no-changes-needed` sibling of `adhocDiffSubstanceProblem`; checks 4-5 extend
// `adhocDiffSubstanceProblem` itself with the false-completion-claim checks. Both reuse
// `extractRequestObjectTokens` (request-object-tokens.js) and `fetchForQueries`
// (arch-import-fetch.js) -- the same primitives get-grounding-source.js's
// `buildRequestObjectGrounding` already uses at REVIEW time -- moved earlier, to draft
// time, so the round-trip closes instead of just getting detected after the fact.

const { extractRequestObjectTokens } = require('./request-object-tokens.js');
const { findOverride, buildOverrideEvent } = require('./gate-override.js');
const { definedLaterNames } = require('./contract-defined-names.js');

// Records an applied owner override on the task's history via the existing task-history sink (appendHistoryEvent). Called for EVERY matched override, even when it
// suppressed nothing (`suppressed` may be []), so a misapplied override can always be found later. task-history.js is required lazily at call time.
function recordGateOverride(task, gate, entry, suppressed) {
  const { type, ...payload } = buildOverrideEvent({ gate, reason: entry.reason, by: entry.by, at: entry.at, suppressed });
  require('./task-history.js').appendHistoryEvent(task, type, JSON.stringify(payload));
}

// --- diff parsing -----------------------------------------------------------

// Unified git diff -> [{ path, kind: 'create'|'delete'|'edit' }]. `path` is the b/ side
// (a/ for a delete). Best-effort; a line it can't parse just isn't a changed file.
function parseChangedFiles(diff) {
  const lines = String(diff || '').split('\n');
  const files = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (!m) continue;
    let kind = 'edit';
    let path = m[2];
    for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) {
      if (/^diff --git /.test(lines[j])) break;
      if (/^new file mode /.test(lines[j])) { kind = 'create'; break; }
      if (/^deleted file mode /.test(lines[j])) { kind = 'delete'; path = m[1]; break; }
    }
    files.push({ path, kind });
  }
  return files;
}

// --- classification helpers -----------------------------------------------

const DOC_PATH_RE = /(^|\/)(docs?|adr)(\/|$)|(^|\/)(README|CHANGELOG|CHANGES|HISTORY|CONTRIBUTING|AGENTS)(\.[\w-]+)?$|\.(md|mdx|markdown|rst|txt|adoc)$/i;
const isDocPath = (p) => DOC_PATH_RE.test(p);

// Does the task text ask for actual code, not just prose? A pure "write an ADR for X"
// task has none of these; job-list ("renderJobListTab() in index.html") and second-brain
// ("a new task source in src/task-sources.js") both do. Fallback only -- see
// extractDeclaredFiles below for why the task's own "Files:" line is checked FIRST.
const CODE_SIGNAL_RE = /\b(src|python|scripts|lib|app|dashboard|templates)\/|\.(js|jsx|ts|tsx|py|sh|go|rb|rs|java|html|css)\b|\b(implement|endpoint|route|task source|new (?:module|file|source|helper)|render\w*\(|def \w+\(|function \w+|wire (?:it|this|the|in)|add .{0,25}(?:to|in|into) \w[\w./-]*\.(?:py|js|html|sh)|api route|backend|cursor module|sweep logic)\b/i;

// 2026-09-16, pipeline hardening: CODE_SIGNAL_RE.test(combined) is a blind whole-blob scan
// -- it can't tell "this src/ path is the edit target" from "this src/ path is cited as
// existing context" any more than the Files:-line-absent fallback it guards. Confirmed
// live, 4+ instances: a genuinely doc-only task (e.g. "prepend an invariant note to
// AGENTS.md stating that doc accuracy is enforced by scripts/check-doc-link.sh and
// src/doc-accuracy-check.js") got hard-blocked 3/3 attempts insisting it "asks for a real
// code change," because the citation sentence itself contains code-shaped tokens.
// CITATION_CONTEXT_RE marks the common phrasings a path is cited THROUGH rather than
// targeted BY ("enforced by", "already exists", "documented in", "see", ...) -- a sentence
// containing one of these is excluded from the code-signal scan, same "citation vs.
// target" distinction extractDeclaredFiles/extractDeclaredTargets already draw elsewhere
// in this file, just applied to the blind-scan fallback path instead of a structured one.
const CITATION_CONTEXT_RE = /\b(?:enforced by|already (?:exist|implement|cover|handle|contain)s?|documented in|as (?:shown|described|documented|seen|specified) in|mentioned in|cited in|referenced in|defined in|lives? in|found in|(?:anchor|grounding) is real|confirmed (?:real|in)|the (?:real|grounding) (?:source|evidence))\b/i;

// 2026-09-21 (needs-clarification clearing, in-app chat design review): the citation markers above cannot keep up with prose. Two genuine documentation tasks
// (an AGENTS.md invariant note; a research note under docs/research/) were still blocked 3/3 by sentences that mention a code path only to say it is NOT to be touched
// ("... not files to edit", "Do NOT modify any file under src/", "cited only as a grounding anchor, not an edit target"), that merely name one inside the text the
// deliverable must contain ("the guard clause in src/foo.js"), or that are the pipeline's own boilerplate ("implement against it directly").
// Enumerating more negative markers is unbounded, and dropping whole sentences would also wave through real code tasks ("Change the timeout in src/foo.js but do not touch
// the tests"). An earlier draft that required an affirmative edit verb on EVERY path sentence broke real code tasks with unlisted verbs ("Combine job types into rows in
// index.html"). So:
//   1. negated verb phrases ("do not touch", "not files to edit", "does not implement") and the boilerplate are stripped from each sentence before the scan;
//   2. with NO stated documentation deliverable the scan is exactly the legacy one (any remaining code signal wants code);
//   3. only when the task positively states a documentation deliverable ("append ... to AGENTS.md", "create a new Markdown file at docs/...") do PATH-ONLY sentences
//      (a code path with no edit verb and no code phrase) stop counting; a sentence with a phrase signal (implement, endpoint, new module, ...), an affirmative edit
//      verb, or one that opens with an imperative ("Lazy-load the rows in index.html") on a code path still wants code.
const CODE_PATH_SIGNAL_RE = /\b(?:src|python|scripts|lib|app|dashboard|templates)\/|\.(?:js|jsx|ts|tsx|py|sh|go|rb|rs|java|html|css)\b/i;
const CODE_PHRASE_SIGNAL_RE = /\b(?:implement|endpoint|route|task source|new (?:module|file|source|helper)|render\w*\(|def \w+\(|function \w+|wire (?:it|this|the|in)|add .{0,25}(?:to|in|into) \w[\w./-]*\.(?:py|js|html|sh)|api route|backend|cursor module|sweep logic)\b/i;
// A verb glued to identifier characters is part of a NAME, not a request: "lease-delete+yield", "file.delete", "get_move_set" (2026-10-15, GPU broker verification tasks: a documentation task that cites
// `lease-delete+yield` as evidence was blocked as asking for a code change). The lookbehind/lookahead keep a sentence-final "delete." and "delete the lease" as verbs.
const AFFIRMATIVE_EDIT_VERB_RE = /(?<![-_+/.:])\b(?:change|edit|update|modify|replace|rewrite|append|prepend|insert|remove|delete|add|fix|create|write|refactor|extract|move|rename)\b(?![-_+/:]|\.\w)/i;
// A negator, up to three filler words, then an edit-ish verb: "do NOT modify", "not files to edit", "does not implement", "must not be edited".
const NEGATED_VERB_RE = /\b(?:do\s*n[o']?t|don['’]t|does\s*n[o']?t|doesn['’]t|must\s+not|should\s+not|never|not|no)\b(?:\s+[\w'’-]+){0,3}?\s+(?:edit\w*|modif\w*|chang\w*|touch\w*|implement\w*|updat\w*|writ\w*|add\w*|alter\w*|delet\w*|creat\w*|replac\w*|rewrit\w*|insert\w*|remov\w*|fix\w*)\b/gi;
// The sentence the needs-clarification picker appends to a human's answer ("This answer resolves the open question(s) above -- implement against it directly rather than
// re-asking for clarification"): pipeline text, never a request to write code.
const PIPELINE_BOILERPLATE_RE = /\bimplement against (?:it|this|that|the answer)\b[^.!?\n]*/gi;
// An affirmative sentence whose object is a documentation file: "Append X to AGENTS.md", "Create a single NEW Markdown file at docs/research/x.md".
const DOC_DELIVERABLE_RE = /\b(?:append|prepend|create|write|add|merge|insert|document|record|draft)\b[^.!?\n]{0,160}?(?:\.md\b|\.txt\b|\bdocs?\/|\bMarkdown\b|\bADR\b|\bREADME\b|\bAGENTS\b)/i;
// A task that says outright its code is read-only / nothing else is touched (2026-10-15: "RULES: read-only on the code; write ONLY the one findings file named below (a NEW file, nothing else
// changed)" was itself read as a code request because of "NEW file" and "write"). Only meaningful together with a stated documentation deliverable, see wantsCodeChange.
const READ_ONLY_RE = /\bread-only\b|\bnothing else (?:is |was |gets )?(?:touched|changed|modified|edited)\b|\bchange nothing else\b|\bwrite ONLY the one\b/i;

// Markdown emphasis or backticks around a plain word ("Do **not** open", "__never__ edit", "`delete`") hide a negator or code word from the regexes below.
// Strip the markup from plain words only. A path token (it contains "/" or ".") keeps its backticks or emphasis.
function normaliseEmphasis(text) {
  return String(text || '')
    .replace(/(?<![\w*])\*\*([A-Za-z][A-Za-z' -]*?)\*\*(?![\w*/.])/g, '$1')
    .replace(/(?<![\w_])__([A-Za-z][A-Za-z' -]*?)__(?![\w_/.])/g, '$1')
    .replace(/`([A-Za-z][\w-]*)`/g, '$1');
}

// Prohibition triggers. A code signal AFTER one of these in the same sentence is a negated request, not a request for code.
const PROHIBITION_TRIGGER_RE = /\b(do\s+not|don['’]t|never|no|without)\b/i;

function stripNonRequests(sen) {
  return sen.replace(NEGATED_VERB_RE, ' ').replace(PIPELINE_BOILERPLATE_RE, ' ');
}

// Scan one text: { docDeliverable, tripping: [code-signal sentences left after stripping citations, negations and boilerplate] }.
function scanForCodeSignals(text) {
  // Split on sentence-ending punctuation only -- NOT a bare colon, unlike this file's
  // other sentence-scoped scans. A colon here routinely introduces elaboration that's
  // still part of the SAME citation ("The code anchor is real: src/foo.js defines ..."),
  // and splitting on it would separate the citation marker from the very code-signal
  // token it's meant to cover.
  const sentences = normaliseEmphasis(text).split(/(?<=[.!?])\s+|\n+/);
  const excluded = [];
  let docDeliverable = false;
  const tripping = [];
  for (let si = 0; si < sentences.length; si++) {
    const sen = sentences[si];
    if (CITATION_CONTEXT_RE.test(sen)) continue;
    // A prohibition ("Do not open src/x.js") negates the code signals that come AFTER its trigger in the same sentence. A signal BEFORE the trigger is a real request
    // ("Change the timeout in src/foo.js but do not touch the tests"), so such a sentence is left to the normal scan.
    const prohib = PROHIBITION_TRIGGER_RE.exec(sen);
    if (prohib && CODE_SIGNAL_RE.test(sen.slice(prohib.index + prohib[0].length)) && !CODE_SIGNAL_RE.test(sen.slice(0, prohib.index))) {
      excluded.push({ event: 'prohibition-excluded-from-signal', sentenceIndex: si, trigger: prohib[1].toLowerCase() });
      continue;
    }
    let cleaned = stripNonRequests(sen);
    const doc = DOC_DELIVERABLE_RE.exec(cleaned);
    if (doc) {
      docDeliverable = true;
      // The deliverable clause ("Create docs/x.md") is the request itself and its object is a document: its verb must not read as an
      // edit of the code paths this same sentence goes on to cite as evidence ("... containing the audit table (routes/chat.py = ...)").
      cleaned = cleaned.replace(doc[0], ' ');
    }
    if (CODE_SIGNAL_RE.test(cleaned)) tripping.push(cleaned);
  }
  return { docDeliverable, tripping, excluded };
}

// A code PATH merely named, cited or described does not make a sentence a request -- but a sentence that OPENS WITH AN IMPERATIVE does, whatever the verb: "Lazy-load the job
// rows in index.html", "Combine job types into expandable rows in index.html" (verbs no list will ever fully cover; caught in review of the first version of this gate, which
// only honoured the listed verbs and so waved such a request through as documentation-only whenever a doc deliverable was also stated). Imperative = the first word is a plain
// word (not a path, not a "Label:") that is not a determiner, pronoun, conjunction/copula or a documentation/citation verb (cite, describe, mention, ...): "The guard clause in
// src/x.js", "It lives in src/x.js", "Cite src/x.js", "Files: src/x.js" and "src/x.js is cited ..." all stay non-requests. A wrong call here only blocks a documentation task
// for a human look; the opposite mistake ships code as docs, so this leans to counting.
const NON_IMPERATIVE_LEAD_RE = /^(?:(?:and|then|also|but|so|next|finally|plus)\s+)?(?:the|this|that|these|those|it|its|they|their|there|a|an|each|every|any|all|some|one|both|if|when|where|while|because|since|which|what|how|why|who|is|are|was|were|be|do|does|did|can|could|should|would|will|may|might|must|not|no|never|only|just|note|see|per|cite|cites|reference|mention|quote|describe|explain|state|list|include|link|summari[sz]e|name|refer|show|record|document|for|as|in|on|at|by|with|without|from|of)$/i;
// ...AND it must aim the verb at a code file: "in / into / to / inside / within <path>.<code ext>" (an imperative that merely has a path somewhere in the sentence is not enough:
// "Populate it with at least three rows: routes/chat.py:140-148 (...)" and "Decision 1: ... touching scripts/local-worker.sh" are documentation, and a first version of this
// rule, dry-run over the real queue, flipped both). A "Label:" / "Decision 1:" lead is not a verb either.
const TARGET_PATH_RE = /\b(?:in|into|to|inside|within)\s+(?:the\s+|its\s+|a\s+)?(?:[\w.-]+\/)*[\w.-]+\.(?:js|jsx|ts|tsx|py|sh|go|rb|rs|java|html|css)\b/i;
// Verbs that ask the author to LOOK at a file, never to change it (2026-10-16: two read-only design/findings tasks, "Ground it in the current code with path:line ... in src/task-sources.js" and
// "Read the real history ... the existing task sources in src/task-sources.js", were blocked because "Ground" / "Read" are not on the non-verb list above and the file is named after "in"). None of
// these is a mutating verb; a sentence that ALSO contains a real edit verb ("Read the helper and rename it in src/a.js") still counts, see opensWithImperative.
const READING_LEAD_RE = /^(?:read|ground|check|confirm|verify|compare|survey|inspect|review|examine|trace|count|group|audit|map|identify|investigate|analy[sz]e|look|study|scan|grep|search|find|classify|tabulate|quantify|cross-check|cross-reference)$/i;
function opensWithImperative(c) {
  const m = /^[\s>*\-\d.)]*([A-Za-z][A-Za-z-]*)(?=\s)/.exec(c);
  if (!m || NON_IMPERATIVE_LEAD_RE.test(m[1]) || !TARGET_PATH_RE.test(c)) return false;
  // A first word followed by a colon is a label/heading (e.g. "Questions: which functions..."), not an imperative verb
  if (/^[\s>*\-\d.)]*[A-Za-z][A-Za-z-]*\s*:/.test(c)) return false;
  return !(READING_LEAD_RE.test(m[1]) && !AFFIRMATIVE_EDIT_VERB_RE.test(c));
}
// A sentence still counts as asking for code when it has a phrase signal, an affirmative edit verb, or opens with an imperative.
const requestsCode = (c) => CODE_PHRASE_SIGNAL_RE.test(c) || AFFIRMATIVE_EDIT_VERB_RE.test(c) || opensWithImperative(c);

// rawText is the task's own (human / pipeline authored) text; combined is rawText + the drafting model's plan. When the raw text itself states a documentation deliverable it
// GOVERNS: the plan of a documentation task is full of sentences describing what the document will cite or quote ("cite src/drift-scan.js and its runner function", a quoted
// closing line that begins "Add ..."), which say nothing about what the task is asking for.
function wantsCodeChange(combined, rawText = null) {
  if (rawText) {
    const raw = scanForCodeSignals(rawText);
    // A stated documentation deliverable AND an explicit read-only statement: the verbs and phrases in code-citing sentences describe what the document will verify, so only a sentence
    // that opens with an imperative aimed at a code path ("Rename the helper in src/a.js") still asks for code.
    if (raw.docDeliverable && READ_ONLY_RE.test(rawText)) return raw.tripping.some(opensWithImperative);
    if (raw.docDeliverable) return raw.tripping.some(requestsCode);
  }
  const all = scanForCodeSignals(combined);
  if (!all.tripping.length) return false;
  if (!all.docDeliverable) return true; // legacy behaviour, unchanged
  return all.tripping.some(requestsCode);
}

// 2026-09-08, Grimmethy: "fix the gate" -- root-caused live (a docs-only checklist-tick
// task blocked as "the task asks for a code change" because its own PLAN cited a real
// src/ file as justifying EVIDENCE for the tick, not as an edit target). CODE_SIGNAL_RE
// above just regex-scans the whole combined rawText+planText blob for anything
// code-shaped -- it can't tell "a src/ path is the edit target" from "a src/ path is
// mentioned in passing." Second Brain [[dspy]] research applied: DSPy's own reward_fn
// convention (dspy.Refine/BestOfN, replacing dspy.Assert/Suggest) validates a prediction's
// explicit, typed OUTPUT FIELD (`pred.answer`, `pred.summary`) -- never scans the
// surrounding free-form reasoning text for signals -- specifically because reasoning can
// legitimately reference things the deliverable itself doesn't touch. This pipeline
// already has the equivalent of a typed output field for "what files does this task
// touch": prompts.js instructs every task-generating prompt (research/deep-dive,
// pipeline-debrief, brain-dump-sort recommendations, ...) to emit a "Files: <comma,
// separated, REAL paths>" line, "copied verbatim" and cited as the authoritative scope.
// extractDeclaredFiles parses that structured line when present and uses IT (not the
// free-text regex) to decide whether the task wants code -- CODE_SIGNAL_RE remains the
// fallback for the (older/manual) task shapes that never had a Files: line to begin with.
function extractDeclaredFiles(text) {
  const m = /^Files:\s*(.+)$/im.exec(String(text || ''));
  if (!m) return null;
  const raw = m[1].trim();
  if (!raw || /^none[.,:;]*$/i.test(raw)) return [];
  return raw
    .split(',')
    // Strip a trailing "(lines ~464-467)"-style annotation, backticks, and trailing
    // sentence punctuation -- the convention allows citing a path with a parenthetical
    // note, but the PATH itself is still what's being declared.
    .map((s) => s.replace(/\(.*?\)/g, '').replace(/`/g, '').replace(/[.,:;]+\s*$/, '').trim())
    .filter(Boolean);
}

// Verbs that make a delete legitimate.
const DELETE_INTENT_RE = /\b(delet\w+|remov\w+|drop\w*|deprecat\w+|rip out|tear out|get rid of|eliminat\w+|no longer needed|obsolete)\b/i;

// Explicit "do NOT touch X" / "never touches X" restriction clauses -> forbidden paths.
// Sentence-scoped so a path from an unrelated later sentence is never pulled in.
const RESTRICTION_SENTENCE_RE = /\b(?:do ?n(?:'?o?)?t|don['’]t|never|must not|no other|nothing (?:else |but )?(?:in|under)|not (?:touch|modif|chang|edit))\b.*?\b(?:touch\w*|modif\w+|chang\w+|edit\w+|alter\w+|updat\w+|delet\w+|writ\w+ (?:to|into))\b|\b(?:never|does ?n(?:'?o)?t) (?:touch\w*|modif\w+)\b/i;

// Imperative edit verbs -- gates extractDeclaredTargets' rawText-BODY scan (source 4,
// below) so a path merely cited for context doesn't get mistaken for an edit target.
const EDIT_VERB_RE = /\b(?:change|edit|update|modify|replace|rewrite|append|prepend|insert|remove|delete|add|fix)\b/i;

// A sentence that REPORTS the result of a scope check ("No other `src/` file modified --
// `git status --porcelain src/` -- PASS") is evidence about what was done, not a restriction on
// what may be done -- but it trips RESTRICTION_SENTENCE_RE's "no other ... modified" branch and
// the extractors below then forbid every path it names, including the task's own edit targets
// (adhoc-brain-dump-bd-1788906657760, blocked twice on `forbidden "src/"`). Verification
// evidence -- a git status/diff command, --porcelain/--stat, a PASS/FAIL verdict, a checked box,
// or "verified"/"confirmed" -- marks a report. An imperative prohibition ("do not", "never",
// "must not") in the same sentence wins: "Never modify src/x.js -- verify with git diff" is
// still a restriction that merely mentions a check.
const VERIFICATION_MARKER_RE = /\bgit (?:status|diff)\b|--porcelain\b|--stat\b|\b(?:PASS|FAIL)\b|\[x\]|[\u2713\u2714]|\b[Vv]erified\b|\b[Cc]onfirmed\b/;
const IMPERATIVE_PROHIBITION_RE = /\b(?:do ?n(?:'?o?)?t|don['\u2019]t|never|must not|should not|shouldn['\u2019]t|may not)\b/i;
function isVerificationReport(sentence) {
  return VERIFICATION_MARKER_RE.test(sentence) && !IMPERATIVE_PROHIBITION_RE.test(sentence);
}

const EXCEPTION_MARKER_RE = /\b(?:other than|except(?: for)?|apart from|aside from|besides)\b/i;

function extractForbiddenPaths(text) {
  const out = new Set();
  const add = (raw) => {
    let s = String(raw || '').trim().replace(/^[`'"(]+|[`'".,;)]+$/g, '');
    if (!s) return;
    if (/^(src|python|scripts|lib|tests?|docs|node_modules)$/i.test(s)) s = s.toLowerCase() + '/';
    out.add(s);
  };
  const sentences = String(text || '').split(/(?<=[.!?:])\s+|\n+/);
  for (let sen of sentences) {
    if (!RESTRICTION_SENTENCE_RE.test(sen)) continue;
    if (isVerificationReport(sen)) continue;
    // "Does not touch any file other than `x`" / "nothing except x" names the ONE file that may change: what follows the exception marker is the exemption, never a prohibition
    // (HUB0040 2/3 was blocked on `matches forbidden "src/decompose-premise-check.js"`, the file it was told to edit).
    const exemption = EXCEPTION_MARKER_RE.exec(sen);
    if (exemption) sen = sen.slice(0, exemption.index);
    for (const p of sen.matchAll(/\b(?:src|python|scripts|lib|tests?|docs|node_modules)\/[\w./@-]*[\w]/gi)) add(p[0]);
    for (const p of sen.matchAll(/[\w./@-]+\.(?:js|jsx|ts|tsx|py|sh|go|rb|rs|java|html|css|json|ya?ml)\b/gi)) add(p[0]);
    // (?!\/[A-Za-z0-9_-]) after the capture group (2026-09-15, root-caused live): without
    // it, "...the occurrences in src/local-draft.js..." matches "in " + "src" here just as
    // readily as an actual directory-scope restriction like "anything under the src
    // directory" -- both look identical to this regex up through the bare keyword. The
    // lookahead blocks exactly the case where what follows is a real path segment
    // ("src/whatever", which this line's OWN sibling regex above already extracts
    // correctly as its own specific forbidden path), while still matching a bare trailing
    // reference like "anything under src/" or "this task never touches src/" (nothing
    // path-like immediately after the slash, or no slash at all).
    for (const p of sen.matchAll(/(?:anything|everything|any(?: of the)? files?)?\s*(?:under|inside|within|in)\s+(?:the\s+)?["'`]?(src|python|scripts|lib|tests?|docs)(?!\/[A-Za-z0-9_-])["'`]?(?:\s+(?:dir\w*|folder|tree|directory))?/gi)) add(p[1]);
    if (/\b(?:under|anything|everything|whole|entire|any (?:file|change) (?:in|under))\b/i.test(sen)) {
      // Same reasoning as the loop above -- a restriction sentence can trip this
      // trigger-word check (e.g. its own "anything under...") while ALSO citing an
      // unrelated specific path elsewhere in the same sentence; without the lookahead,
      // "src/some-file.js" mentioned anywhere in such a sentence would wrongly add bare
      // "src" as forbidden too.
      for (const p of sen.matchAll(/\b(src|python|scripts|lib)(?!\/[A-Za-z0-9_-])\b/gi)) add(p[1]);
    }
  }
  return [...out];
}

function pathHitsForbidden(changedPath, forbidden) {
  const cp = changedPath.replace(/^\.\//, '');
  const base = cp.split('/').pop();
  return forbidden.find((f) => {
    if (f.endsWith('/')) return cp === f.slice(0, -1) || cp.startsWith(f);
    if (cp === f) return true;
    // path with no extension ("src/apply-adhoc-diff") -> match "src/apply-adhoc-diff.js"
    // ... or, when the restriction names a directory without the trailing slash ("Do not touch `docs/audit/`" is extracted as "docs/audit"), anything under it
    if (f.includes('/') && !/\.\w+$/.test(f)) return cp === f || cp.startsWith(`${f}.`) || cp.startsWith(`${f}/`);
    // a bare filename restriction matches by basename
    if (!f.includes('/')) return base === f || base.startsWith(`${f}.`);
    return false;
  });
}

// Paths the task ITSELF declares as an edit target: the structured `Files:` line, a
// path token in a non-restriction fragment of the title (a decompose / "wire up" task
// names the file it must edit right in its title), or an explicit `edit_file` /
// `EDIT ... <path>` mention in the plan body. Mirror image of the 2026-09-08 "fix the
// gate" change on check 3 (a path cited as EVIDENCE misread as an edit target): a
// scope-discipline clause in the task's OWN plan -- "No other lines in `index.html`
// were modified", "Do not touch CSS, HTML structure" -- is guidance on how to edit the
// target carefully, not a prohibition on touching it at all. extractForbiddenPaths'
// output is filtered against this set so the forbidden-path gate only ever fires for a
// path that is NOT one of the task's declared targets.
function extractDeclaredTargets(task, planText = '', { includeCreated = true } = {}) {
  const out = new Set();
  const add = (raw) => {
    const s = String(raw || '').trim().replace(/^[`'"(]+|[`'".,;)]+$/g, '').replace(/^\.\//, '');
    if (s) out.add(s);
  };
  const rawText = task && ((task.promptContext && task.promptContext.rawText) || task.title);
  // 1. The authoritative structured `Files:` line, when the task has one.
  for (const p of (extractDeclaredFiles(rawText) || [])) add(p);
  // 2. Path tokens in the TITLE -- but only from fragments that are NOT themselves a
  //    restriction clause, so "Refactor src/a.js, do not touch src/b.js" keeps b.js
  //    forbidden. Same two token regexes extractForbiddenPaths uses.
  for (const frag of String((task && task.title) || '').split(/(?<=[.!?:;])\s+|\s+[—-]\s+/)) {
    if (RESTRICTION_SENTENCE_RE.test(frag)) continue;
    for (const m of frag.matchAll(/\b(?:src|python|scripts|lib|tests?|docs|node_modules)\/[\w./@-]*[\w]/gi)) add(m[0]);
    // `(?!\()`: a CALL such as `res.json()` / `fs.readFile()` in a title is code, not a file path (2026-10-08: two TaxHarvest tasks whose title is the whole
    // brain-dump text, "`res.json()` on a non-JSON 200 ...", were blocked by the plan-target guard as "cites missing-file target(s): res.json"; same shape as #514).
    for (const m of frag.matchAll(/[\w./@-]+\.(?:js|jsx|ts|tsx|py|sh|go|rb|rs|java|html|css|json|ya?ml|md)\b(?!\()/gi)) add(m[0]);
  }
  // 3. Explicit edit-target mentions in the plan body.
  const plan = String(planText || '');
  for (const m of plan.matchAll(/\b(?:edit_file|write_file)\b[^\n]*?`([\w./@-]+\.\w+)`/gi)) add(m[1]);
  for (const m of plan.matchAll(/\b(?:EDIT\b|Wire up\b[^\n]*?\binto)\b[^\n]*?`([\w./@-]+\.\w+)`/gi)) add(m[1]);
  // 4. A leading "In `<path>`, <verb> ..." clause in the rawText BODY, not just the TITLE
  // (2026-09-16, pipeline hardening) -- a decompose child's title sometimes names a
  // DIFFERENT file than the one its own rawText body actually instructs editing (the
  // parent decompose pass chose the title; the per-symbol instruction lives in the body
  // prose, e.g. "In `python/test_build_graph.py`, change the module docstring on line 2
  // ..."), so that real, explicitly-named target was invisible to every source above and
  // could get wrongly caught by a forbidden-path restriction meant for sibling sub-tasks.
  // Deliberately narrow (the path must be the subject of a LEADING "In X," clause, not
  // just co-located anywhere in a sentence that happens to also contain an edit verb) --
  // a looser same-sentence scan reintroduces the exact false-positive shape this fixes: a
  // sentence like "Prepend a note stating X is enforced by scripts/check-doc-link.sh" has
  // an edit verb (Prepend) and a path (scripts/check-doc-link.sh) that are NOT the same
  // thing; only the tight leading-clause anchor tells target from citation apart.
  //
  // Tolerates one parenthetical aside between the path and the comma (2026-09-19,
  // ghost-in-the-machine retroactive audit): "In src/group-b-worktree-diff.test.js
  // (append at end, after the stacked-branch tests), add two tests:" is a completely
  // ordinary way to write a leading "In X, ..." clause, but the old regex demanded the
  // comma immediately after the path -- missing this declared target let a SEPARATE
  // extraction gap (extractForbiddenPaths reading the plan's own "no other changes to
  // `<file>`" self-scoping language as if it forbade that exact file) go unreconciled,
  // wrongly blocking a 9-attempt-and-counting task from touching the one file it was
  // explicitly told to edit. The aside's own comma(s) are inside the parens, so `[^)]*`
  // stays balanced without needing real paren-nesting support.
  for (const p of leadingInClauseTargets(rawText)) add(p);
  // 5. The SAME leading "In `<path>`, <verb> ..." clause, but in the PLAN body instead of
  // the task's own rawText (2026-09-19, same incident as the parenthetical fix above,
  // second half): the model's OWN plan frequently declares its edit target this exact
  // way -- "In `src/local-draft.js`, immediately before the `try {` ..., add exactly:" --
  // when the human task text never named the file at all (it described a symptom/
  // behavior, e.g. "task.localRejectCount read inside the try without null-guard", and
  // left the model's own grep-grounded plan to pin the real site). rawText-only scoping
  // (rule 4 above) never saw this, so a real, singular declared target went unrecognized
  // and a self-scoping "No other file in `src/` is modified" sentence elsewhere in that
  // SAME plan broadly forbade all of src/ -- including the one file the plan had just
  // named as its edit target two paragraphs earlier.
  for (const p of leadingInClauseTargets(plan)) add(p);
  // 6. An imperative edit verb whose OBJECT is a backticked concrete file path, in a non-restriction sentence of the rawText body
  // (2026-10-25, adhoc-clear-pidfile-...-1792936771585, blocked on `diff touches server/core/comfy_proc.py (matches forbidden "comfy_proc.py")`):
  // "In the gpu-broker repo, modify `server/core/comfy_proc.py`'s `_clear_pidfile()` ..." names its target, but it is not the "In `<path>`," leading
  // shape rules 4/5 accept, so the same task's own scope sentence ("Do not change anything else in comfy_proc.py ...") forbade the file it had just been
  // told to edit. Kept narrow like rule 4: the path must be the verb's direct object (optionally after "the file"), so a path that is merely cited in
  // a sentence that happens to contain a verb is still not a target.
  for (const p of verbObjectTargets(rawText)) add(p);
  // 7. A file the task or its own plan says to CREATE / WRITE, or calls its deliverable ("Create docs/audit-x.md.", "Create the deliverable as a single plain-text file at `notes/x.txt`",
  // "The deliverable is the note file `notes/x.txt`"): a new file is a declared target exactly like an edited one. Without this a documentation task whose scope sentences mention that
  // same file ("the diff must be exactly one new file ...", "do not also modify it") had it forbidden (HUB0125 1/2) and was judged docs-only (HUB0002 2/2).
  if (includeCreated) {
    for (const p of createTargets(rawText)) add(p);
    for (const p of createTargets(plan)) add(p);
  }
  // 8. Acceptance criteria (2026-12-24, research task refused 9x as docs-only): with NO Files: line, the document paths the CRITERIA section names are declared
  // targets too, so a diff that creates exactly those documents is a documentation deliverable. Only when EVERY path the criteria name is a document: one code
  // path in the criteria means the task asks for code, and no criteria target is added (see criteriaDocTargets).
  if (includeCreated && (extractDeclaredFiles(rawText) || []).length === 0) {
    for (const p of criteriaDocTargets(rawText, plan)) add(p);
  }
  return [...out];
}

// Rule 8 of extractDeclaredTargets: the text under a `CRITERIA:` heading (up to the next markdown heading), in either the task text or its plan.
function criteriaSection(text) {
  const s = String(text || '');
  const m = /^\s*(?:#+\s*)?(?:\*\*)?CRITERIA:?(?:\*\*)?\s*$/im.exec(s);
  if (!m) return '';
  const rest = s.slice(m.index + m[0].length);
  const next = /^\s*#/m.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

// File-path-shaped tokens in the criteria that end in a doc or code extension. Returns the document paths only when every such path is a document; a code path
// anywhere in the criteria returns [] so the task keeps being judged as asking for code.
const CRITERIA_PATH_RE = /(?:[\w@-]+\/)*[\w@-]+\.[A-Za-z]{1,8}\b/g;
const CRITERIA_PATH_EXT_RE = /\.(?:md|mdx|markdown|rst|txt|adoc|js|jsx|ts|tsx|py|sh|go|rb|rs|java|html|css|json|ya?ml)$/i;
function criteriaDocTargets(rawText, planText) {
  const body = `${criteriaSection(rawText)}\n${criteriaSection(planText)}`;
  const paths = new Set();
  for (const m of body.matchAll(CRITERIA_PATH_RE)) {
    if (CRITERIA_PATH_EXT_RE.test(m[0])) paths.add(m[0]);
  }
  if (paths.size === 0) return [];
  if ([...paths].some((p) => !isDocPath(p))) return [];
  return [...paths];
}

// Rule 7 of extractDeclaredTargets: "create|write|generate [the|a ... file] [at] <path>" or "deliverable is ... <path>" in a sentence that is not itself a restriction.
function createTargets(text) {
  const out = [];
  const PATH = '`?([\\w./@-]+\\.\\w+)`?(?!\\()';
  for (const frag of String(text || '').split(/(?<=[.!?;])\s+|\n+/)) {
    if (RESTRICTION_SENTENCE_RE.test(frag) || IMPERATIVE_PROHIBITION_RE.test(frag)) continue;
    const a = new RegExp(`^[\\s\\d.)*>#-]*(?:create|write|generate|author)\\s+(?:the\\s+|a\\s+|an\\s+|new\\s+|single\\s+|plain-text\\s+|deliverable\\s+|as\\s+)*(?:file\\s+)?(?:at\\s+|named\\s+)?${PATH}`, 'i').exec(frag);
    if (a) out.push(a[1]);
    const b = new RegExp(`\\bdeliverable\\s+is\\s+(?:exactly\\s+)?(?:the\\s+|one\\s+)?(?:\\w+\\s+){0,3}?(?:file\\s+)?${PATH}`, 'i').exec(frag);
    if (b) out.push(b[1]);
  }
  return out;
}

// Rule 6 of extractDeclaredTargets: "<modify|edit|change|update|rewrite|replace|fix> [the file] `<path>`" in a sentence that is not itself a restriction.
function verbObjectTargets(text) {
  const out = [];
  for (const frag of String(text || '').split(/(?<=[.!?:;])\s+|\n+/)) {
    // IMPERATIVE_PROHIBITION_RE too: RESTRICTION_SENTENCE_RE needs `edit\w+`, so "Never edit `x`" is not caught by it, and a prohibited file must not become a target.
    if (RESTRICTION_SENTENCE_RE.test(frag) || IMPERATIVE_PROHIBITION_RE.test(frag)) continue;
    for (const m of frag.matchAll(/\b(?:modify|edit|change|update|rewrite|replace|fix)\s+(?:the\s+file\s+)?`([\w./@-]+\.\w+)`(?!\()/gi)) out.push(m[1]);
  }
  return out;
}

// Shared by extractDeclaredTargets' rules 4 and 5 -- a leading "In `<path>` (aside)?,
// <verb> ..." clause, scanned against whichever text is passed (task rawText or plan
// body). See rule 4's own header comment for the full rationale and false-positive shape
// this stays deliberately narrow to avoid reintroducing.
// A clause that ends with a colon may carry its edit verb in the list that follows it (2026-12-04, adhoc-ff-3-3b-3b-cleanup-entry-on-task-state-change-1796383549307,
// blocked on `diff touches scripts/local-worker.sh (matches forbidden "scripts/local-worker.sh")`): "In scripts/local-worker.sh, when task moves to
// review/done/blocked:\n- Remove its entry ..." has no verb before the colon, so the target was missed and the lane's own plan caution "Do not touch the 3a
// claim block at `scripts/local-worker.sh:1104`" forbade the whole file. Only the list items directly after the colon count (lines starting with -, *, + or
// a number), and a restriction item never supplies the verb.
const LIST_ITEM_RE = /^(?:[-*+]|\d+[.)])\s+/;
// `rest` is the text after the colon clause; its lines are read as whole lines (a list item may hold its own colon, "- Trigger: on change").
function verbInFollowingList(rest) {
  const lines = String(rest || '').split('\n');
  if (lines.length && !lines[0].trim()) lines.shift();
  for (const line of lines) {
    const item = line.trim();
    if (!LIST_ITEM_RE.test(item)) return false;
    if (RESTRICTION_SENTENCE_RE.test(item) || IMPERATIVE_PROHIBITION_RE.test(item)) continue;
    if (EDIT_VERB_RE.test(item)) return true;
  }
  return false;
}

function leadingInClauseTargets(text) {
  const out = [];
  const src = String(text || '');
  let cursor = 0;
  for (const frag of src.split(/(?<=[.!?:;])\s+|\n+/)) {
    const at = src.indexOf(frag, cursor);
    if (at >= 0) cursor = at + frag.length;
    const sentence = frag.trim();
    if (RESTRICTION_SENTENCE_RE.test(sentence)) continue;
    const leading = /^(?:In|At)\s+[`'"]?([\w./@-]+\.\w+)(?!\()[`'"]?\s*(?:\([^)]*\)\s*)?,/i.exec(sentence);
    if (!leading) continue;
    if (EDIT_VERB_RE.test(sentence) || (sentence.endsWith(':') && at >= 0 && verbInFollowingList(src.slice(cursor)))) out.push(leading[1]);
  }
  return out;
}

// Loose path equality shared by the forbidden-vs-target reconciliation. Mirrors
// pathHitsForbidden's own matching latitude but symmetric: a bare filename or an
// extensionless dir-prefix restriction still lines up with the concrete target path.
function pathsRefEqual(a, b) {
  const na = String(a || '').replace(/^\.\//, '');
  const nb = String(b || '').replace(/^\.\//, '');
  if (!na || !nb) return false;
  if (na === nb) return true;
  const hasExt = (s) => /\.\w+$/.test(s);
  // Directory-shaped forbidden entry ("src/", from extractForbiddenPaths' bare-"src"
  // normalization) reconciles against any target file it contains ("src/local-draft.js")
  // -- same "declared target wins" rule the extensionless-prefix checks below already
  // give a bare-name restriction, just for the trailing-slash directory spelling. Without
  // this, a task whose own plan says e.g. "don't touch other files under src/" produces a
  // forbidden "src/" entry that this function can never reconcile against the task's own
  // declared target (it only handled "src/foo" vs "src/foo.js", not "src/" vs
  // "src/foo.js") -- so the gate blocked the task from editing the exact file it was told
  // to edit. Confirmed live 2026-09-13 on adhoc-add-spec-comment-at-call-site-in-src-
  // local-draft-js-1789232601161-1.
  if (na.endsWith('/') && nb.startsWith(na)) return true;
  if (nb.endsWith('/') && na.startsWith(nb)) return true;
  if (na.includes('/') && !hasExt(na) && (nb === na || nb.startsWith(`${na}.`))) return true;
  if (nb.includes('/') && !hasExt(nb) && (na === nb || na.startsWith(`${nb}.`))) return true;
  // Same basename when BOTH sides are concrete files with a known extension -- covers the
  // common shape where the restriction clause writes a bare "index.html" and the target
  // (and the diff) carry the full "python/dashboard/templates/index.html".
  if (hasExt(na) && hasExt(nb) && !na.endsWith('/') && !nb.endsWith('/')) {
    return na.split('/').pop() === nb.split('/').pop();
  }
  return false;
}

// --- the gate -------------------------------------------------------------

function isAdhoc(task) {
  return !!task && (task.source === 'manual' || task.domain === 'adhoc');
}

const PLAN_TARGETS_HINT = 'Implement the actual change in the file(s) the plan/task names';

// --- false-completion-claim helpers (checks 4-5) ---------------------------

// "all 14 tests pass" / "all 24 tests" / "12 tests added" / "8 tests passing" -- the
// specific phrasing corpus incidents actually used. Deliberately narrow (a claim this
// check can't parse just isn't checked, never blocks).
const ALL_N_TESTS_RE = /\ball\s+(\d+)\s+tests?\b/i;
const N_TESTS_CLAIM_RE = /\b(\d+)\s+tests?\s+(?:pass(?:es|ed|ing)?|added)\b/i;

// Whole-suite run phrases: when the summary or task text mentions one of these, a STATUS
// claim like "All 14 tests pass" is about the ENTIRE test suite (not just the diff's
// added tests), so the check must skip -- comparing the status count to the diff's added
// test defs would always fail spuriously.
const WHOLE_SUITE_RUN_RE = /\b(?:test\/\*\.test\.js|npm test|full suite|whole suite|all tests|node --test|unittest discover|pytest)\b/i;

// Test files a test command names in the task text or summary: `python3 -m unittest <module-or-path> ...` and `node --test <file> ...`.
// A bare unittest module name ("test_x") is read as "test_x.py". Pure string parsing; returns [] when no test command is named.
const NAMED_TEST_CMD_RE = /\b(?:python3?\s+-m\s+unittest|node\s+--test)\b([^\n`]*)/gi;
const TEST_ARG_TOKEN_RE = /^[\w./-]+$/;
function namedTestFiles(text) {
  const out = [];
  for (const m of String(text || '').matchAll(NAMED_TEST_CMD_RE)) {
    for (const raw of m[1].trim().split(/\s+/)) {
      const tok = raw.replace(/[.,;:]+$/, '');
      if (!tok || !TEST_ARG_TOKEN_RE.test(tok) || !/test/i.test(tok)) break;
      out.push(/[./]/.test(tok) ? tok : `${tok}.py`);
    }
  }
  return out;
}

// `kind` separates a QUANTITY claim about the diff ("12 tests added") from a STATUS report
// ("All 14 tests pass" -- the N tests in the file, which can far exceed what this diff adds
// when it extends an existing test file; change_review AC-72 caught the 1054f01 regression
// where a truthful "All 5 tests pass" after adding 1 test to a 4-test file was rejected).
function extractClaimedTestCount(summary) {
  const all = ALL_N_TESTS_RE.exec(summary);
  if (all) return { count: Number(all[1]), kind: 'status' };
  const m = N_TESTS_CLAIM_RE.exec(summary);
  if (!m) return null;
  return { count: Number(m[1]), kind: /added/i.test(m[0]) ? 'added' : 'status' };
}

// Counts distinct test definitions ADDED by the diff (Python def test_..., JS it()/test()).
// Line-level, not AST -- consistent with this file's existing diff-parsing style.
function countAddedTestDefs(diff) {
  let n = 0;
  for (const line of String(diff || '').split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    if (/\bdef\s+test_\w+\s*\(/.test(line) || /\b(?:it|test)\(\s*['"`]/.test(line)) n++;
  }
  return n;
}

// "creates the file `x.py`" / "created file 'x.js'" -- checked against parseChangedFiles'
// own `create`-kind entries.
const CREATES_FILE_RE = /creat(?:e|ed|es)\s+(?:the\s+|a\s+)?(?:new\s+)?file\s+[`'"]([^`'"]+)[`'"]/i;

function extractClaimedCreatedFile(summary) {
  const m = CREATES_FILE_RE.exec(summary);
  return m ? m[1].trim() : null;
}

// --- no-changes-needed claim helpers (adhocNoChangesClaimProblem) ----------

const ALREADY_COVERED_RE = /already covered:/i;

// Every line under "Already covered:" (or anywhere else in the summary -- a citation
// written in prose still counts), so a token that appears ANYWHERE in the response text
// is treated as covered, not just inside the literal header block.
function tokenMentioned(token, summary) {
  return summary.toLowerCase().includes(String(token).toLowerCase());
}

// Returns null if the diff looks like a real, on-task implementation, else
// { code, reason, retryFeedback }.
// Does this task's text ask for a code change? The task's own "Files:" line is authoritative when present; otherwise the (negation-aware) scan above.
function taskWantsCodeFromText(rawText, combined) {
  const declaredFiles = extractDeclaredFiles(rawText);
  return declaredFiles ? declaredFiles.some((p) => !isDocPath(p)) : wantsCodeChange(combined, rawText);
}

// Task-level form of the same decision (for the known-fixed-failures registry): the gate's verdict on `task` with a docs-only diff, without needing a diff.
function declaredEditTargetsAllDocs(task, planText = '') {
  const editTargets = extractDeclaredTargets(task, planText, { includeCreated: false });
  return editTargets.length > 0 && editTargets.every((t) => isDocPath(t));
}

// 2026-11-02 (stalled-task loop: HUB0125 1/2 "Create docs/audit-....md", HUB0002 2/2 "Write the research note", both parked 'diff only touches documentation -- the task asks for a code
// change'): a task whose every declared target (edit OR create) is a document, whose diff creates exactly those documents, and in which no sentence OPENS WITH AN IMPERATIVE aimed at a code
// path, is asking for the document. The keyword scan trips on the descriptive sentences ("mapping ... to getConceptTimeline at src/concepts.js:185", "a row for src/x.js / fileHub()") that a
// document-writing task is full of. A sentence like "Also rename foo in src/a.js" still opens with an imperative, so a task that really wants code stays blocked.
function isCreatedDocDeliverable(task, planText, rawText, files) {
  const targets = extractDeclaredTargets(task, planText, { includeCreated: true });
  if (!targets.length || !targets.every((t) => isDocPath(t))) return false;
  if (!files.length || !files.every((f) => targets.some((t) => pathsRefEqual(f.path, t)))) return false;
  return !scanForCodeSignals(rawText).tripping.some(opensWithImperative);
}

// Exact path tokens the task text names in a non-restriction sentence that also carries a create or change verb ("Add a test in src/foo.test.js").
// Used only to exempt a changed file from the forbidden-path check when its normalized path EXACTLY equals a named path. Never prefix matching.
const NAMED_PATH_NEGATION_RE = /\b(?:not|no|never|without|avoid|unchanged|don['’]t|do\s+not|must\s+not)\b/i;
const NAMED_PATH_VERB_RE = /\b(?:create|add|implement|change|update|modify|edit|write|rename|replace|wire|append|prepend|insert|remove|delete|fix|refactor|move)\b/i;
const NAMED_PATH_TOKEN_RE = /(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]+/g;
function normalizeDiffPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^[`'"(\[]+|[`'"),;:\]]+$/g, '');
}
function collectNamedDiffPaths(task, planText = '') {
  const rawText = (task && task.promptContext && task.promptContext.rawText) || (task && task.title) || '';
  const named = new Set();
  for (const text of [rawText, planText]) {
    for (const sen of String(text || '').split(/(?<=[.!?:;])\s+|\n+/)) {
      if (NAMED_PATH_NEGATION_RE.test(sen) || !NAMED_PATH_VERB_RE.test(sen)) continue;
      for (const m of sen.match(NAMED_PATH_TOKEN_RE) || []) {
        const p = normalizeDiffPath(m);
        if (p) named.add(p);
      }
    }
  }
  return named;
}

function taskWantsCodeChange(task) {
  const rawText = (task && task.promptContext && task.promptContext.rawText) || (task && task.title) || '';
  const planText = (task && (task.planResponse || task.lastGoodPlan)) || '';
  if (declaredEditTargetsAllDocs(task, planText)) return false;
  return taskWantsCodeFromText(rawText, `${rawText}\n${planText}`);
}

function adhocDiffSubstanceProblem(task, rawDiff, summary = '') {
  if (!isAdhoc(task) || !String(rawDiff || '').trim()) return null;
  const rawText = (task.promptContext && task.promptContext.rawText) || task.title || '';
  const planText = task.planResponse || task.lastGoodPlan || '';
  const combined = `${rawText}\n${planText}`;
  const files = parseChangedFiles(rawDiff);
  if (files.length === 0) return null; // can't parse -- don't block on this check

  // 0. Quality-floor scan: added skips or suppressions, deleted test files, removed assertions.
  let floorFindings;
  try {
    floorFindings = require('./diff-floor.js').floorViolations(rawDiff, { task });
  } catch (err) {
    return {
      code: 'quality-floor-unparseable',
      reason: `quality-floor scan could not read the diff: ${err.message}`,
      retryFeedback: 'Your diff could not be parsed as a unified diff. Re-emit a clean diff for the listed files.',
    };
  }
  if (floorFindings.length) {
    const list = floorFindings.slice(0, 5).map((v) => `${v.kind} ${v.file}:${v.line}`).join('; ');
    return {
      code: 'quality-floor',
      reason: `diff lowers the quality bar: ${list}`,
      retryFeedback: `Your diff lowers the quality bar: ${list}. Do not add skipped tests or lint/type suppressions, do not delete test files, and do not remove assertions. Restore what was removed. ${PLAN_TARGETS_HINT}.`,
    };
  }

  // 1. Explicit "do NOT touch X" violation -- most specific, checked first. A path the
  //    task itself declares as an edit target is never "forbidden": its own plan's
  //    scope-discipline language ("no other lines in index.html were modified") must not
  //    lock the drafter out of the file it was told to change. See extractDeclaredTargets.
  const targets = extractDeclaredTargets(task, planText);
  const forbidden = extractForbiddenPaths(combined)
    .filter((f) => !targets.some((t) => pathsRefEqual(f, t)));
  const forbiddenOverride = findOverride(task, 'forbidden-path');
  const forbiddenSuppressed = [];
  if (forbidden.length) {
    // A file the task itself names exactly (in a create/change sentence, not a restriction) is exempt; directory and basename restrictions still apply to every other file.
    const namedDiffPaths = collectNamedDiffPaths(task, planText);
    const violations = files.map((f) => ({ f, hit: pathHitsForbidden(f.path, forbidden) })).filter((v) => v.hit && !namedDiffPaths.has(normalizeDiffPath(v.f.path)));
    if (violations.length && forbiddenOverride) {
      for (const v of violations) forbiddenSuppressed.push(v.f.path);
    } else if (violations.length) {
      const list = violations.map((v) => `${v.f.path} (matches forbidden "${v.hit}")`).join(', ');
      return {
        code: 'forbidden-path',
        reason: `diff touches ${list} -- the task explicitly says not to`,
        retryFeedback: `Your diff modified ${violations.map((v) => v.f.path).join(', ')}, which the task EXPLICITLY forbids ("${forbidden.join('", "')}"). Discard those changes entirely. ${PLAN_TARGETS_HINT}, and nowhere else.`,
      };
    }
  }

  if (forbiddenOverride) recordGateOverride(task, 'forbidden-path', forbiddenOverride, forbiddenSuppressed);

  // 2. Deletes a file the task never asked to delete.
  const deletes = files.filter((f) => f.kind === 'delete');
  // The chat-answer label names "deletes" as an owner matter (chat-task-requeue.js answerReachLine); that line asks for nothing.
  if (deletes.length && !DELETE_INTENT_RE.test(rawText.replace(/^What this answer is good for: .*$/gm, ''))) {
    const list = deletes.map((d) => d.path).join(', ');
    return {
      code: 'unrequested-delete',
      reason: `diff deletes ${list} but the task never asked to delete anything`,
      retryFeedback: `Your diff DELETES ${list}. The task never asked for a deletion -- removing a file is almost certainly wrong here. Do not delete anything. ${PLAN_TARGETS_HINT}.`,
    };
  }

  // 3. Docs-only diff for a task that clearly wants code. The task's own "Files:" line
  // (when present) is authoritative -- see extractDeclaredFiles's own header for why a
  // free-text keyword scan can't distinguish an edit target from a cited-as-evidence
  // path. Only falls back to CODE_SIGNAL_RE's blind scan when no Files: line exists.
  const docsOverride = findOverride(task, 'docs-only');
  const docsSuppressed = [];
  const nonDoc = files.filter((f) => !isDocPath(f.path));
  // A task whose own declared edit targets are ALL documentation (its Files: line, a path in its title, or a file it says to create) is a documentation task no matter how many code paths
  // its text cites as evidence (HUB0117 3/4: "Edit `docs/local-delegation.md` ... point to `agent-manager.env.example`").
  // (Files this task says to CREATE are left out here: "Create docs/x.md ... Then update src/y.js" must still read as asking for code.)
  const docOnlyTargets = declaredEditTargetsAllDocs(task, planText);
  if (nonDoc.length === 0 && !docOnlyTargets) {
    // 2026-11-04 (TaxHarvest stall clearing): when the diff is docs-only, also check whether the task itself is plausibly a documentation task -- title/description mentions
    // README / runbook / docs / documentation and the diff only touches those named docs, with NO imperative verb aimed at a code path AND no code file in any declared target.
    // A task whose text is about updating documentation should not be rejected for producing exactly that. This sits BEFORE the legacy `taskWantsCodeFromText` check so a genuine
    // docs task passes even when its description cites code paths as evidence (the very shape that stalls adhoc tasks).
    const taskTitle = task.title || '';
    const taskDesc = (task.promptContext && task.promptContext.rawText) || '';
    const combinedTitleDesc = `${taskTitle}\n${taskDesc}`;
    const mentionsDocs = /README|runbook|documentation|\bdocs?\b/i.test(combinedTitleDesc);
    // Check if the diff only touches documentation files
    const allFilesAreDocs = files.length > 0 && files.every((f) => isDocPath(f.path));
    // Check for any code-related signal that would indicate this is a mixed task (code + docs)
    // rather than a pure docs task:
    // 1. A Files: line that includes a code path
    // 2. An imperative verb aimed at a code path
    // 3. A declared target that is a code file
    // 4. A declared target that doesn't match the diff (task says create X, diff creates Y)
    // A Files: list may also stand inside a line ("Add a health check. Files: python/dashboard/app.py, docs/x.md."), where extractDeclaredFiles does not look.
    const inlineFiles = [...rawText.matchAll(/(?<=[.!?]\s)Files:\s+([^\n]+?)(?=\.\s|\.?$)/gm)].flatMap((m) => m[1].split(/,\s*|\s+/)).map((p) => p.replace(/^[`'"(]+|[`'").,;:]+$/g, '')).filter((p) => /^[\w./-]+\.\w+$/.test(p));
    const hasCodeInFilesLine = (extractDeclaredFiles(rawText) || inlineFiles).some((p) => !isDocPath(p));
    const hasCodeImperative = scanForCodeSignals(rawText).tripping.some(opensWithImperative);
    const allTargets = extractDeclaredTargets(task, planText, { includeCreated: true });
    const hasCodeTarget = allTargets.length > 0 && allTargets.some((t) => !isDocPath(t));
    // Check if the diff creates a different doc than declared
    const declaredDocs = allTargets.filter((t) => isDocPath(t));
    const hasMismatchedDoc = declaredDocs.length > 0 && !declaredDocs.some((d) => files.some((f) => pathsRefEqual(f.path, d)));
    // If any code signal is present OR the diff doesn't match the declared docs, this is not a pure docs task
    if (mentionsDocs && allFilesAreDocs && (hasCodeInFilesLine || hasCodeImperative || hasCodeTarget || hasMismatchedDoc)) {
      // Fall through to the legacy check below
    } else if (mentionsDocs && allFilesAreDocs) {
      // Pure docs task: no code signals, diff matches declared docs -> pass
      if (docsOverride) recordGateOverride(task, 'docs-only', docsOverride, []);
      return null;
    }
    // Mixed task (code + docs) that only produced docs: provide specific feedback about missing code
    if (taskWantsCodeFromText(rawText, combined) && !isCreatedDocDeliverable(task, planText, rawText, files)) {
      // Identify what code the task asked for but the diff didn't include
      const declaredFiles = extractDeclaredFiles(rawText);
      const declaredCodePaths = declaredFiles ? declaredFiles.filter((p) => !isDocPath(p)) : [];
      const codeImperativeTargets = scanForCodeSignals(rawText).tripping
        .filter((sen) => opensWithImperative(sen))
        .map((sen) => {
          const m = /\b(?:in|into|to|inside|within)\s+(?:the\s+|its\s+|a\s+)?([\w.-]+\/[\w.-]+\.(?:js|jsx|ts|tsx|py|sh|go|rb|rs|java|html|css))\b/i.exec(sen);
          return m ? m[1] : null;
        })
        .filter(Boolean);
      const missingCode = [...new Set([...declaredCodePaths, ...codeImperativeTargets])];
      const feedbackBase = `Your diff only created/edited documentation (${files.map((f) => f.path).join(', ')}). That is not the deliverable -- the task asks for a real code change. ${PLAN_TARGETS_HINT}. A doc/ADR, if the task asks for one at all, comes LAST, after the code is written and checked.`;
      const specificFeedback = missingCode.length > 0
        ? ` The task mentions these code paths that your diff should include: ${missingCode.join(', ')}.`
        : '';
      if (docsOverride) {
        for (const f of files) docsSuppressed.push(f.path);
      } else return {
        code: 'docs-only',
        reason: `diff only touches documentation (${files.map((f) => f.path).join(', ')}) -- the task asks for a code change`,
        retryFeedback: `${feedbackBase}${specificFeedback}`,
      };
    }
  }

  if (docsOverride) recordGateOverride(task, 'docs-only', docsOverride, docsSuppressed);

  // 4. A checkable "all N tests pass/added" claim contradicted by the diff's own test defs.
  const claimed = extractClaimedTestCount(summary);
  // A status claim ("All N tests pass") equals the diff's added tests only when the diff
  // CREATES every file it touches (a brand-new test file); against an edited existing file the
  // two are different numbers, so only an explicit "N tests added" claim is comparable there.
  // For a STATUS claim, also skip when the summary or task text mentions a whole-suite run
  // phrase (e.g. "npm test", "full suite", "test/*.test.js", "node --test", "pytest") --
  // that signals the count is about the WHOLE suite, not just the diff's added tests, so
  // comparing it to the diff's added test defs would always fail spuriously.
  const statusIsWholeSuite = claimed && claimed.kind === 'status' && (
    WHOLE_SUITE_RUN_RE.test(summary) || WHOLE_SUITE_RUN_RE.test(rawText)
  );
  // A status claim is also not comparable when the command it reports names a test file the diff does NOT create
  // (e.g. `python3 -m unittest test_a test_b` with test_b already on master): its count covers that file too.
  const namedTests = [...namedTestFiles(rawText), ...namedTestFiles(summary)];
  const statusNamesUncreatedTest = claimed !== null && claimed.kind === 'status'
    && namedTests.some((p) => !files.some((f) => f.kind === 'create' && pathsRefEqual(p, f.path)));
  const comparable = claimed !== null && !statusIsWholeSuite && !statusNamesUncreatedTest && (
    claimed.kind === 'added' || files.every((f) => f.kind === 'create')
  );
  if (comparable) {
    const claimedTests = claimed.count;
    const actualTests = countAddedTestDefs(rawDiff);
    if (actualTests < claimedTests) {
      return {
        code: 'false-test-count-claim',
        reason: `summary claims ${claimedTests} tests but the diff only adds ${actualTests} test definition(s)`,
        retryFeedback: `Your summary claims ${claimedTests} tests, but the diff you produced only adds ${actualTests} test definition(s). If you added tests to the diff, state the count as "N tests added" to match what the diff actually contains. If you are reporting the whole-suite total, phrase it as "suite total N" (e.g. "suite total 42 after this change") rather than implying the diff itself contains that many tests.`,
      };
    }
  }

  // 5. A checkable "creates the file X" claim contradicted by the diff's own file list.
  const claimedFile = extractClaimedCreatedFile(summary);
  if (claimedFile) {
    const created = files.some((f) => f.kind === 'create' && (f.path === claimedFile || f.path.endsWith(`/${claimedFile}`) || claimedFile.endsWith(f.path)));
    if (!created) {
      return {
        code: 'false-file-creation-claim',
        reason: `summary claims it creates \`${claimedFile}\` but the diff has no "new file" entry for that path`,
        retryFeedback: `Your summary claims you created \`${claimedFile}\`, but your diff has no "new file" entry for that path. Either actually create it in the diff, or correct the summary -- do not claim a file exists that your own diff doesn't create.`,
      };
    }
  }

  return null;
}

// The no-changes-needed sibling of adhocDiffSubstanceProblem. Returns null if the claim
// looks genuinely grounded, else { code, reason, retryFeedback }.
function adhocNoChangesClaimProblem(task, summary) {
  if (!isAdhoc(task)) return null;
  const text = String(summary || '');
  if (!text.trim()) return null; // an empty response is handled elsewhere (turn-budget path)

  // Check A: no "Already covered:" block at all -- the single most common shape in the
  // corpus (a bare refusal or meta-commentary response with no coverage breakdown).
  if (!ALREADY_COVERED_RE.test(text)) {
    return {
      code: 'missing-citation-block',
      reason: 'no "Already covered:" block at all',
      retryFeedback: 'You answered RESOLUTION: no-changes-needed but gave no "Already covered:" block. Before that resolution is valid, you MUST list every concrete object/endpoint/field the request names, one line each, as `<object> -- <path>:<symbol>`, pointing at the REAL current file:symbol that covers it. If you cannot fill in a real file:symbol for every object the request names, it is NOT no-changes-needed -- implement the missing part instead.',
    };
  }

  // Check B: a distinctive named object is neither mentioned anywhere in the response NOR
  // findable anywhere in the live repo -- a double-negative confirmation the "already
  // covered" claim is false for that specific object.
  //
  // Drop identifiers that the task text declares as being created/defined by a later
  // subtask: those names are legitimately not in the repo yet, so a "RESOLUTION:
  // no-changes-needed" (the work was already delivered by an earlier piece) should not
  // be blocked on them.
  const rawText = (task.promptContext && task.promptContext.rawText) || task.title || '';
  const laterNames = definedLaterNames(rawText);
  const tokens = extractRequestObjectTokens(rawText).filter((tok) => !tokenMentioned(tok, text) && !laterNames.has(tok));
  if (tokens.length === 0) return null;

  let fetchForQueries;
  try {
    ({ fetchForQueries } = require('./arch-import-fetch.js'));
  } catch {
    return null; // can't verify -- don't block on this check
  }
  const variantToTok = new Map();
  const queries = [];
  for (const tok of tokens) {
    for (const v of new Set([tok, tok.toLowerCase(), tok.toUpperCase()])) {
      if (!variantToTok.has(v)) { variantToTok.set(v, tok); queries.push(v); }
    }
  }
  let hits = [];
  try {
    hits = fetchForQueries(queries).hits || [];
  } catch {
    return null; // grep failed -- don't block on this check
  }
  const hasHit = new Set();
  for (const h of hits) { const tok = variantToTok.get(h.query); if (tok) hasHit.add(tok); }
  const ungrounded = tokens.filter((tok) => !hasHit.has(tok));
  if (ungrounded.length === 0) return null;

  const list = ungrounded.map((t) => `"${t}"`).join(', ');
  return {
    code: 'ungrounded-named-object',
    reason: `the request names ${list}, which appears in neither your "Already covered:" citations nor anywhere in the current repo`,
    retryFeedback: `The request names ${list}. Your response doesn't cite it, and a search of the current repo found no trace of it either -- that is a strong signal it is NOT already covered. For each of these, either point at the real file:symbol that implements it, or implement the missing piece. Do not answer no-changes-needed while any of these remain unaccounted for.`,
  };
}

// --- import-binding steps in a plan (HUB0159 · 1/3) ---------------------------
//
// A plan step that tells the implementer to add a require/import binding is exactly where
// a token-gesture plan tends to show itself. Two deterministic shapes are worth a retry
// round-trip:
//   - >= 2 separate import-binding steps: spreading one binding across several steps
//     almost always means the plan is doing the wiring instead of the feature;
//   - exactly 1 import-binding step that never shows the binding verbatim (no complete
//     require('...') / import ... from '...' statement inside its fenced snippet): the
//     implementer has to guess the exact line and where it goes.
//
// Tightened heuristic (this is the point of this check, and why it was never a blind
// keyword scan): a binding token ONLY counts when it appears INSIDE a fenced code block
// (```...```). A `require(` or `import ... from` mentioned in plain prose -- a citation,
// an explanation, a quoted example -- is NOT an import-binding step, so a plan that merely
// talks about a binding is never flagged.

const PLAN_IMPORT_BINDING_TOKEN_RE = /\brequire\s*\(|\bimport\b[^\n;]*\bfrom\b/;
// A VERBATIM anchor: the complete statement with a quoted module specifier, which is what
// the implementer can actually `find` and place an edit against.
const PLAN_IMPORT_VERBATIM_ANCHOR_RE = /\brequire\s*\(\s*['"][^'"\n]+['"]\s*\)|\bimport\s+(?:\{[^}\n]*\}|[A-Za-z_$][\w$]*)\s+from\s+['"][^'"\n]+['"]/;

// Per-branch tally: every pass/flag branch in planImportBindingProblem increments exactly
// one counter before returning, so a wrongly-dismissed case can be located by inspecting
// which branch fired (sibling gates in this file have no equivalent; this is local to the
// new heuristic).
const planImportBindingStats = {
  skippedNotAdhoc: 0,
  passNoImportStep: 0,
  passVerbatimAnchor: 0,
  flagMissingVerbatimAnchor: 0,
  flagTooManySteps: 0,
};

// Returns null if the plan's import-binding steps look sane, else
// { code, reason, retryFeedback }.
function planImportBindingProblem(task, summary) {
  if (!isAdhoc(task)) {
    planImportBindingStats.skippedNotAdhoc++;
    return null;
  }
  // The plan text (planResponse / lastGoodPlan) plus the caller-supplied summary.
  const text = `${String(task.planResponse || task.lastGoodPlan || '')}\n${String(summary || '')}`;

  // Fenced blocks only: an unclosed trailing fence still captures to end-of-text.
  const blocks = [];
  const fenceRe = /```[\s\S]*?(?:```|$)/g;
  let m;
  while ((m = fenceRe.exec(text)) !== null) blocks.push(m[0]);

  const steps = blocks.filter((b) => PLAN_IMPORT_BINDING_TOKEN_RE.test(b));
  if (steps.length === 0) {
    planImportBindingStats.passNoImportStep++;
    return null; // no fenced import-binding step -- prose mentions never count
  }
  if (steps.length >= 2) {
    planImportBindingStats.flagTooManySteps++;
    return {
      code: 'too-many-import-binding-steps',
      reason: `the plan spreads import bindings across ${steps.length} separate fenced steps`,
      retryFeedback: 'Your plan has more than one step adding a require/import binding. That is almost always the wiring being done instead of the feature. Collapse it to ONE step that adds the single binding the feature needs, then spend the rest of the plan on the feature itself.',
    };
  }
  if (steps.some((b) => PLAN_IMPORT_VERBATIM_ANCHOR_RE.test(b))) {
    planImportBindingStats.passVerbatimAnchor++;
    return null; // exactly one step and it shows the verbatim binding statement to find/add
  }
  planImportBindingStats.flagMissingVerbatimAnchor++;
  return {
    code: 'missing-verbatim-find-anchor',
    reason: "the plan's single import-binding step shows the binding only in shorthand -- no verbatim require('...') / import ... from '...' statement inside its fenced snippet",
    retryFeedback: "Your single import-binding step never shows the exact line to add. Put the verbatim statement (e.g. const { x } = require('./module.js'); or import x from './module.js'); inside a fenced code block in that step, together with the existing line it goes after, so the edit has a findable anchor.",
  };
}

module.exports = {
  adhocDiffSubstanceProblem, adhocNoChangesClaimProblem, parseChangedFiles, extractForbiddenPaths,
  extractDeclaredTargets, pathsRefEqual, taskWantsCodeChange,
  planImportBindingProblem, planImportBindingStats,
};
