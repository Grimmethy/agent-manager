'use strict';

// Reusable core of scripts/extract-core-ui.js's real V8-parser-oracle extraction, pulled
// out so both the original CLI and a deterministic apply path (file-decompose-to-hub.js's
// script-extract move kind) can use the exact same, already-proven logic instead of two
// implementations drifting apart.
//
// 2026-09-07 ("Ghost in the Machine" concept, Grimmethy: "Build the thing please" -- see
// its own concepts.json entry for the full incident): a script-extract move-child task
// (tasks-and-branches.js) was left to the model as a text-generation job even though this
// exact extraction is 100% mechanical -- the model reinvented a worse, hand-rolled Python
// brace-scanner, got 8 of 26 symbols right, ran out of context, and correctly escalated
// rather than claim false success. This module is what lets the move be applied
// deterministically instead, the same way file-decompose-to-hub.js's flask-blueprint
// moves already get a deterministic wiring step (wire-decomposed-blueprints.js) rather
// than trusting the model to do something code can do with certainty.
//
// The technique itself (Node's own `vm` module as a compile-only oracle for "does this
// candidate slice parse as a complete unit") is unchanged from extract-core-ui.js's own
// header: it eliminates the "hand-rolled lexer desyncs on a template literal / regex
// literal" bug class by construction, since V8 understands every real JS construct with
// full fidelity no hand-rolled state machine can match.
//
// 2026-09-08, Grimmethy: "Yes, please build it" -- extended to plain .js/.mjs/.cjs source
// files, not just JS embedded in an HTML <script> block. Root-caused live: a file-
// decompose hub splitting src/review-task.js (a plain .js file) had every one of its
// moves fall back to move.kind:'module-extract' -- the ONLY category with no deterministic
// apply path at all -- purely because moveTemplateFor (file-decompose-plan-pass.js) and
// staticCheckScriptExtractMove (file-decompose-to-hub.js) both hard-gated this whole
// mechanism on `.html`. The V8-oracle technique above has nothing HTML-specific in it --
// locateFunction/parsesCleanly/findParamsClose/findBodyClose already operate on a plain
// string of JS. The ONLY genuinely HTML-specific work was finding/rewriting the <script>
// block itself; every function below now takes an `isHtml` option (default true, so every
// existing caller's behavior is byte-for-byte unchanged) that skips straight to treating
// the WHOLE source as one script scope when false -- exactly the fix this exact incident
// needed: a plain .js decompose can now skip the model-driven agentic-write tier entirely
// for its actual symbol moves, the same way an .html decompose already could.

const vm = require('vm');
const fs = require('fs');
const path = require('path');

// Every non-src <script>...</script> block, with the 1-based HTML line of its opening tag
// and the JS body's starting character offset within the full HTML text.
function findScriptBlocks(html) {
  const blocks = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    if (/\bsrc\s*=/.test(m[1])) continue;
    const bodyStart = m.index + m[0].indexOf('>', m[1].length) + 1;
    const openLine = html.slice(0, m.index).split('\n').length;
    blocks.push({ body: m[2], bodyStart, openLine });
  }
  return blocks;
}

// Name is historical (predates plain-.js source support) -- purely a line-counter over
// whatever text it's given, no HTML-specific behavior at all.
function htmlLineFor(html, offset) {
  return html.slice(0, offset).split('\n').length;
}

// Compile-only (never runs) syntax check -- the oracle. Returns true iff `src` parses as a
// standalone, complete script.
function parsesCleanly(src) {
  try {
    // eslint-disable-next-line no-new
    new vm.Script(src, { filename: 'oracle-check.js' });
    return true;
  } catch {
    return false;
  }
}

// Finds the index of the ')' that closes the parameter list opened at `openIdx` (where
// text[openIdx] === '('), by trying each ')' after it, in order, wrapped as a throwaway
// function declaration -- the first one that parses wins (see module header for why the
// first success is always correct).
function findParamsClose(text, openIdx) {
  for (let i = openIdx + 1; i < text.length; i++) {
    if (text[i] !== ')') continue;
    if (parsesCleanly(`function f${text.slice(openIdx, i + 1)}{}`)) return i;
  }
  return -1;
}

// Same idea for the function body opened at `openIdx` (where text[openIdx] === '{').
// `isAsync` must match the real declaration -- a body containing `await` is a genuine
// SyntaxError when wrapped in a plain function, which would make every candidate fail
// even though the true close is in there.
function findBodyClose(text, openIdx, isAsync) {
  const wrapper = isAsync ? 'async function f()' : 'function f()';
  for (let i = openIdx + 1; i < text.length; i++) {
    if (text[i] !== '}') continue;
    if (parsesCleanly(`(${wrapper}${text.slice(openIdx, i + 1)})`)) return i;
  }
  return -1;
}

// Locates one named top-level function's [start, endInclusive] character range within
// `body`. Anchors the search to a line that starts (no leading whitespace) with
// `function NAME(` or `async function NAME(`, explicitly excluding call sites (never at
// column 0 immediately followed by the `function` keyword). Returns { problem } when the
// symbol can't be confidently located -- never a guess.
function locateFunction(body, name) {
  const declRe = new RegExp(`^((?:async\\s+)?function)\\s+${name}\\s*\\(`, 'm');
  const declMatch = declRe.exec(body);
  if (!declMatch) return { problem: 'declaration not found at top level' };
  const isAsync = /^async/.test(declMatch[1]);
  const start = declMatch.index;
  const parenOpen = start + declMatch[0].length - 1;
  const parenClose = findParamsClose(body, parenOpen);
  if (parenClose === -1) return { problem: 'could not resolve parameter list close' };
  const braceOpen = body.indexOf('{', parenClose + 1);
  if (braceOpen === -1) return { problem: 'no function body opening brace found' };
  if (body.slice(parenClose + 1, braceOpen).trim() !== '') {
    return { problem: 'unexpected content between parameter list and body' };
  }
  const braceClose = findBodyClose(body, braceOpen, isAsync);
  if (braceClose === -1) return { problem: 'could not resolve function body close' };
  return { start, end: braceClose };
}

// Locates every named symbol against the FIRST inline (non-src) <script> block in `html`
// -- this repo's own real shape has exactly one (see extract-core-ui.js's own header);
// a future target with more than one would need each searched in turn, not built here
// since it isn't the current real shape. Returns per-name results plus the resolved
// ranges (sorted by position, with an overlap check) -- pure, no file I/O.
//
// isHtml:false (2026-09-08): `source` is a plain .js/.mjs/.cjs file, not JS embedded in
// HTML -- the "block" is simply the whole file (offset 0, line 1). Every step below
// (locateFunction, the V8 oracle, overlap detection) already operates on `block.body` as
// an opaque string with no HTML assumptions baked in; only the block-FINDING step differs.
function locateFunctions(source, names, { isHtml = true } = {}) {
  let block;
  if (isHtml) {
    const blocks = findScriptBlocks(source);
    if (blocks.length === 0) {
      return { ok: false, error: 'no inline (non-src) <script> block found', results: [], ranges: [], block: null };
    }
    [block] = blocks;
  } else {
    block = { body: source, bodyStart: 0, openLine: 1 };
  }

  const results = [];
  const ranges = [];
  for (const name of names) {
    const loc = locateFunction(block.body, name);
    if (loc.problem) {
      results.push({ name, status: loc.problem });
      continue;
    }
    const startLine = htmlLineFor(source, block.bodyStart + loc.start);
    const endLine = htmlLineFor(source, block.bodyStart + loc.end);
    ranges.push({ name, start: loc.start, end: loc.end, startLine, endLine });
    results.push({ name, status: 'OK', startLine, endLine });
  }

  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].start <= ranges[i - 1].end) {
      results.find((r) => r.name === ranges[i].name).status =
        `overlaps ${ranges[i - 1].name} (${ranges[i - 1].startLine}-${ranges[i - 1].endLine})`;
    }
  }

  const ok = results.every((r) => r.status === 'OK');
  return { ok, results, ranges, block };
}

// Pure extraction: given the full source text and an ordered list of function names,
// either resolves ALL of them cleanly and returns the new file content + rewritten
// original, or returns ok:false with the exact per-name problems -- never a partial
// result. This is what both the CLI's --write and the deterministic apply path share;
// neither one ever writes anything unless every symbol resolved.
//
// isHtml:false (2026-09-08): `source` is a plain .js/.mjs/.cjs file. The located block IS
// the whole file (bodyStart 0), so the rewritten body already IS the new whole-file
// content -- there is no <script> tag or insertion point to rewrite. Returned as
// `newSource` (not `newHtml`, which stays HTML-specific) so a caller can't mistake one
// shape for the other.
function buildExtraction(html, names, { newFileUrl, isHtml = true } = {}) {
  const located = locateFunctions(html, names, { isHtml });
  if (!located.ok) {
    return { ok: false, problems: located.results.filter((r) => r.status !== 'OK'), results: located.results };
  }
  const { block, ranges } = located;
  const ordered = ranges.slice().sort((a, b) => a.start - b.start);
  const funcTexts = ordered.map((r) => block.body.slice(r.start, r.end + 1));
  const newFileContent = `${funcTexts.join('\n\n')}\n`;

  let newBody = block.body;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const r = ordered[i];
    let end = r.end + 1;
    while (newBody[end] === '\n') end += 1; // eat the function's own trailing blank line(s)
    newBody = newBody.slice(0, r.start) + newBody.slice(end);
  }
  newBody = newBody.replace(/\n{3,}/g, '\n\n');

  if (!isHtml) {
    return { ok: true, newFileContent, newSource: newBody, results: located.results };
  }

  const before = html.slice(0, block.bodyStart);
  const after = html.slice(block.bodyStart + block.body.length);
  const scriptSrcTag = newFileUrl ? `<script src="${newFileUrl}"></script>\n` : '';
  const openTagStart = before.lastIndexOf('<script>');
  const newHtml = openTagStart === -1
    ? before + newBody + after
    : before.slice(0, openTagStart) + scriptSrcTag + before.slice(openTagStart) + newBody + after;

  return { ok: true, newFileContent, newHtml, results: located.results };
}

// verifyMove hook (S3 of the hub-tasks extraction, 2026-09-23, mechanical-move-registry.js's
// own header has the full design): a `deterministicApply: 'script-extract'` move child's
// symbols were already proven to resolve at plan time (file-decompose-to-hub.js's
// validatePlan) -- membership in this kind IS the proof, so verifyMove is a plain true.
// This declares that fact where the kind is actually implemented, so decompose-auto-merge.js
// (hub KERNEL code) never needs to know the string 'script-extract' exists.
require('./mechanical-move-registry.js').registerMechanicalMoveKind('script-extract', { verifyMove: () => true });

// Deterministic-review hook (S4a of the hub-tasks extraction, 2026-09-24,
// decompose-review-registry.js's own header has the full design). Moved verbatim from
// review-task.js's former verifyDeterministicScriptExtractDraft -- see its own extensive
// header comment there before this move (2026-09-07 incident: a review model can't hold
// a 600K-char diff in context, so re-deriving and requiring an exact byte match is a
// strictly stronger guarantee than an LLM skim).
require('./decompose-review-registry.js').registerDeterministicReview('script-extract', {
  verify(task, repoRoot, groundingRef) {
    const ctx = task.promptContext;
    // 2026-09-07, Grimmethy ("review blocked the decompose task again, forensic analysis
    // mode"), root-caused live: promptContext.deterministicApply describes TASK-level
    // ELIGIBILITY (set once, persists across every future attempt) -- it does NOT mean
    // THIS specific draft attempt actually went through local-draft.js's
    // tryDeterministicScriptExtractEdit short-circuit. That short-circuit already falls
    // through to the normal agentic drafting path (returns null, advisory-only) whenever
    // its own re-derivation drifts from current repo state -- confirmed exactly this
    // happened for the real stuck task: its history shows "implement-started ... adhoc:
    // local-agentic-write (multi-turn edit/write/run_bash...)" (the NORMAL agentic path,
    // producing a 108,459-char transcript), yet this gate still ran the byte-exact
    // Group-B JSON check against it and hard-rejected with "implementResponse is not
    // valid JSON" -- rejecting a genuine agentic draft purely because it was never
    // SUPPOSED to be JSON in the first place, with zero real review of its actual content.
    // A shape mismatch here means ONLY "this draft did not take the deterministic path" --
    // return null (this gate does not apply) so it falls through to the NORMAL review
    // path below, which can fact-check/vote on it like any other agentic draft, same
    // "advisory-only, never trust a stale assumption" discipline the draft side of this
    // exact feature already uses. Once the shape IS confirmed to genuinely be Group-B
    // JSON, a CONTENT mismatch (checked further below) is a different, more specific
    // signal -- that stays a hard reject, unchanged.
    let parsed;
    try { parsed = JSON.parse(task.implementResponse); } catch {
      return null;
    }
    if (!Array.isArray(parsed) || parsed.length !== 2) {
      return null;
    }
    const [createChange, editChange] = parsed;
    if (!(createChange && createChange.mode === 'create' && createChange.file === ctx.newFile)) {
      return null;
    }
    if (!(editChange && editChange.mode === 'edit' && editChange.file === ctx.sourceFile)) {
      return null;
    }
    // 2026-09-09, root-caused live (file-decompose-hub-autodecomp-adhoc-add-job-stage-
    // groups-...): reading the plain repoRoot working tree here silently APPROVED a stacked
    // sub-task's diff against the wrong base (main, missing earlier sibling moves) --
    // "byte-match a fresh re-derivation" passed because it re-derived against the SAME wrong
    // base the draft itself used, so the mismatch only surfaced later as a real `git apply`
    // failure. groundingRef (from resolveGroundingRef, null for any non-stacked task) reads
    // the real stacked branch tip via git's object database instead.
    let html;
    if (groundingRef) {
      const { readFileAtRef } = require('./stacked-grounding.js');
      html = readFileAtRef(repoRoot, groundingRef, ctx.sourceFile);
      if (html === null) return { ok: false, reason: `could not re-read ${ctx.sourceFile} at ${groundingRef}` };
    } else {
      try { html = fs.readFileSync(path.join(repoRoot, ctx.sourceFile), 'utf8'); } catch (e) {
        return { ok: false, reason: `could not re-read ${ctx.sourceFile}: ${e.message}` };
      }
    }
    // isHtml must match the draft side's own detection (file-decompose-to-hub.js:130) --
    // a plain .js/.mjs/.cjs source has no <script> block, so the default isHtml:true here
    // made locateFunctions fail outright (0 problems, since there's no per-symbol result to
    // report) and hard-rejected every real, correct .js-source script-extract move. Confirmed
    // live 2026-09-13: src/sdk/candidate-fulfillment.js decompose stuck in needs-clarification
    // after 3 identical "symbols no longer resolve against current repo state: " (blank)
    // rejections, even though the draft's extraction was byte-correct each time.
    const isHtml = /\.html?$/.test(ctx.sourceFile);
    const fresh = buildExtraction(html, ctx.symbols, { isHtml });
    if (!fresh.ok) {
      return { ok: false, reason: `symbols no longer resolve against current repo state: ${fresh.problems.map((p) => `${p.name}: ${p.status}`).join('; ')}` };
    }
    if (createChange.content !== fresh.newFileContent) {
      return { ok: false, reason: 'create content does not byte-match a fresh re-derivation of the same extraction' };
    }
    // isHtml:false -> buildExtraction returns `newSource` (whole rewritten file), not
    // `newHtml` (there is no <script>-tag insertion point to rewrite) -- matches the
    // draft-side ternary in local-draft.js's tryDeterministicScriptExtractEdit exactly.
    const freshReplace = isHtml ? fresh.newHtml : fresh.newSource;
    if (editChange.find !== html || editChange.replace !== freshReplace) {
      return { ok: false, reason: 'edit find/replace does not byte-match a fresh re-derivation of the same extraction' };
    }
    return { ok: true };
  },
});

// Deterministic-draft hook (S4a of the hub-tasks extraction, 2026-09-24, found live while
// verifying the file move -- see deterministic-draft-registry.js's own header for the full
// design). Moved verbatim from lib/deterministic-extract.js's former
// tryDeterministicScriptExtractEdit -- see that file's own history / the extensive header
// comment removed there for the full incident this closes (a review model can't hold a
// 600K-char diff in context; the same applies at draft time to a model asked to WRITE one).
require('./deterministic-draft-registry.js').registerDeterministicDraft('script-extract', {
  tryDraft(task, attempt) {
    const { getConfig } = require('./config.js');
    const { resolveGroundingRef, readFileAtRef } = require('./stacked-grounding.js');
    const { appendHistoryEvent } = require('./task-history.js');
    const { recordPlan, recordImplement, recordCritique } = require('./draft-attempt-record.js');
    const { concludeDraft } = require('./lib/draft-lifecycle.js');
    const { captureGroupBDiffInWorktree } = require('./group-b-worktree-diff.js');
    const fs = require('fs');
    const path = require('path');

    const ctx = task.promptContext;
    let repoRoot;
    try { ({ repoRoot } = getConfig()); } catch { return null; }
    if (!repoRoot) return null;

    // groundingRef (resolveGroundingRef, null for any non-stacked task): a stacked
    // sub-task must read the shared branch's tip, not the plain working tree (main's
    // content), or it derives its create/edit pair from the wrong base -- see
    // decompose-review-registry.js's own script-extract registration for the matching
    // review-side incident this mirrors.
    const groundingRef = resolveGroundingRef(task, repoRoot);
    let html;
    if (groundingRef) {
      html = readFileAtRef(repoRoot, groundingRef, ctx.sourceFile);
      if (html === null) return null;
    } else {
      const absSource = path.join(repoRoot, ctx.sourceFile);
      try { html = fs.readFileSync(absSource, 'utf8'); } catch { return null; }
    }

    const isHtml = /\.html?$/.test(ctx.sourceFile);
    const extraction = buildExtraction(html, ctx.symbols, { isHtml });
    if (!extraction.ok) {
      // Drifted since plan-validation time -- fall through to the normal path rather
      // than trust a check that's no longer true. Advisory only, never a block.
      appendHistoryEvent(task, 'advisory', `deterministic script-extract check no longer holds (${extraction.problems.map((p) => `${p.name}: ${p.status}`).join('; ')}) -- falling through to the normal drafting path`);
      return null;
    }

    const groupBChanges = [
      { mode: 'create', file: ctx.newFile, content: extraction.newFileContent },
      { mode: 'edit', file: ctx.sourceFile, find: html, replace: isHtml ? extraction.newHtml : extraction.newSource },
    ];

    const { pipelineDir } = getConfig();
    let rawDiff;
    try {
      rawDiff = captureGroupBDiffInWorktree({
        repoRoot, pipelineDir, implementResponse: JSON.stringify(groupBChanges), worktreeSuffix: task.id, task,
      });
    } catch (e) {
      appendHistoryEvent(task, 'advisory', `deterministic script-extract diff capture failed (${String((e && e.message) || e).slice(0, 200)}) -- falling through to the normal drafting path`);
      return null;
    }
    if (!rawDiff) {
      appendHistoryEvent(task, 'advisory', 'deterministic script-extract move produced an empty diff against real origin content -- falling through to the normal drafting path');
      return null;
    }

    task.planResponse = 'Deterministic script-extract move: every named symbol resolves to a real, unambiguous top-level function declaration via script-extract.js\'s V8-parser oracle -- no search terms or model judgment needed.';
    recordPlan(attempt, { text: task.planResponse, attempts: 0 });
    appendHistoryEvent(task, 'plan-done', 'deterministic script-extract, no model call');

    task.implementResponse = JSON.stringify(groupBChanges);
    require('./first-build.js').setDraftDiff(task, rawDiff);
    task.adhocResolution = 'implemented';
    recordImplement(attempt, { text: task.implementResponse, note: `deterministic script-extract move (${ctx.symbols.length} symbol(s), V8-parser-verified)` });
    appendHistoryEvent(task, 'implement-done', `deterministic script-extract move: ${ctx.symbols.length} symbol(s) moved to ${ctx.newFile}, no model call`);

    task.critiqueOutcome = 'no-issues';
    recordCritique(attempt, { outcome: 'no-issues' });
    appendHistoryEvent(task, 'critique-done', 'no-issues (deterministic move, nothing for a critique pass to add)');

    concludeDraft(task);
    return { succeeded: true, blocked: false };
  },
});

module.exports = {
  findScriptBlocks, htmlLineFor, parsesCleanly, findParamsClose, findBodyClose,
  locateFunction, locateFunctions, buildExtraction,
};
