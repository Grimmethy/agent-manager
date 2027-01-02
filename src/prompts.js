'use strict';

const { ONE_REPLY_RULE } = require('./plan-reply.js');
const { PLAN_UNITS_LINES } = require('./plan-units.js');
const { GIT_OWNERSHIP_RULE } = require('./lib/git-ownership.js');
const { WHOLE_SUITE_RULE } = require('./lib/whole-suite-criteria.js');
const { isRustRepo } = require('./lib/rust-detect.js');
const { candidateSplitToHubEnabled } = require('./lib/candidate-split-route.js');
const { PLAN_LINES: POLL_PLAN_LINES, IMPLEMENT_LINES: POLL_IMPLEMENT_LINES } = require('./lib/poll-avoidance-lines.js');
const { PLAN_LINES: IO_PLAN_LINES, IMPLEMENT_LINES: IO_IMPLEMENT_LINES } = require('./lib/io-avoidance-lines.js');

const path = require('path');
const { groundingBlock, groundingBlockForTask } = require('./prompt-grounding.js');
const { requestText, requestJson } = require('./lib/request-text.js');

// Builds the actual prompt text handed to the local model for each task domain/source.
// Kept in Node (not shell string interpolation) deliberately: prompts embed raw file
// content of unknown shape, and shell here-string interpolation/delimiter rules are the
// wrong tool for splicing in arbitrary text safely. The orchestration script only shells
// out to this file and treats the result as an opaque string.
//
// Per-source prompt-building logic lives in the task-source registry (see
// task-source-registry.js) -- a registered source supplies its own buildPlanPrompt/
// buildImplementPrompt. require('./task-sources.js') below is loaded purely for its side
// effect of populating the registry with this package's 10 built-in sources.
const { getRegisteredSource, updateTaskSource, resolveSourceName } = require('./task-source-registry.js');
const { pendingBlock, filledBlock } = require('./product-spec-assembly.js');
const { anchorFilesPromptBlock, backtickIdentifiers } = require('./task-anchor-files.js');
const { CANONICAL_TOP_LEVEL } = require('./brain-dump-sort-classify.js');
require('./task-sources.js');
const { statedAcceptanceBlock, fixedLiteralsBlock, priorRejectionBlock, priorVerdictBlock, strictCiteConstraintBlock } = require('./lib/prompt-blocks.js');

// Retry hygiene rules: prepended to a retry prompt so the model returns only the deliverable,
// with no meta-commentary and no reference to earlier attempts.
const RETRY_HYGIENE_PREFIX = [
  'Output only the deliverable requested.',
  'Do not include meta-commentary about the task, your process, or your reasoning.',
  'Do not refer to, acknowledge, or explain any prior attempt, previous draft, earlier critique, or retry.',
].join('\n');
const { assemblePrompt } = require('./lib/prompt-assembly.js');
const { troubleLogPlanPrompt, secondbrainPlanPrompt, brainDumpSortPlanPrompt, pathPrefetchResolvePlanPrompt, researchPlanPrompt, pipelineSelfAuditPlanPrompt, pipelineHealthAuditPlanPrompt, uiVisibilityAuditPlanPrompt, stalenessAuditPlanPrompt, productSpecPlanPrompt, backlogDecompositionPlanPrompt } = require('./lib/prompt-planning.js');
const { pathPrefetchResolveImplementPrompt, deepDiveImplementPrompt, backlogDecompositionImplementPrompt, brainDumpSortImplementPrompt } = require('./lib/prompt-implementation.js');
const { resolutionCheckPlanPrompt, resolutionCheckImplementPrompt } = require('./lib/prompt-resolution-check.js');

function truncate(str, max) {
  if (!str) return '';
  return str.length > max ? `${str.slice(0, max)}\n...[truncated]` : str;
}

// Real, byte-exact file content embedded into a prompt for the model to read/quote/
// find-replace against (arch_discovery, deep_dive, arch_import, pipeline_self_audit) --
// centralized here (2026-08-21) both to de-duplicate the identical inline expression this
// replaced at 4 call sites, and to fence each file's content in a real markdown code
// block. The fence isn't cosmetic: a live TokenFold compression-proxy test the same night
// found that content embedded WITHOUT a fence gets treated as ordinary prose and silently
// loses exact whitespace/wording (confirmed: "AT APPLY TIME from what was actually on
// disk" became "...from what was on disk", real code lost all indentation) -- TokenFold's
// own protected-region detector only recognizes fenced code blocks, nothing else. This
// pipeline's exact-match apply path (apply-group-b.js's find/replace) has zero tolerance
// for that kind of loss regardless of whether TokenFold or any other prompt-compression
// layer is in front of Ollama, so fencing real file content is worth doing unconditionally
// -- it costs nothing when no compression proxy is in the path, and is the one thing that
// actually protects this content when one is.
function formatFileContents(files) {
  return (files || []).map((f) => {
    const contextTag = f.context
      ? ` ---   (shown for REFERENCE -- the candidate's prose names this file; it is not on the Files: line, so only edit it if the change genuinely requires it)`
      : '';
    // Cross-repo (2026-09-04): a fetchForQueries/buildPlanGrounding hit from a loaded
    // plugin repo (accessible-roots.js) carries `root`, the absolute path of that OTHER
    // repo -- root-caused via a stuck adhoc task whose real fix lived entirely in
    // agent-manager-hygiene: the model was never told the file it was shown lives in a
    // repo this task's diff cannot reach, so it hallucinated an edit to a same-named path
    // in its own repo instead. Say so explicitly, every place file content is rendered.
    const repoTag = f.root
      ? ` ---   (repo: ${path.basename(f.root)} -- a DIFFERENT repo from the one this task's diff can edit. Do NOT propose a diff against this path or any same-named path in your own repo; if the real fix belongs here, describe the exact change needed in prose and say this task cannot complete it directly.)`
      : '';
    return `--- ${f.path} ---${contextTag}${repoTag}\n\`\`\`\n${f.content}\n\`\`\``;
  }).join('\n\n');
}

// Shared by every "real code change" source (arch_review, trouble_log, adhoc/manual): the
// apply step is a fully deterministic script (apply-group-b.js) with no LLM involved -- it
// consumes JSON shaped like exactly one of create/edit/delete, applied via a grammar-
// constrained decode. A single object covers a one-file change; a JSON ARRAY of them covers
// a change spanning multiple files.
const groupBJsonInstructions = [
  'Now output ONLY JSON describing the concrete file change(s) your corrected plan calls for -- nothing else, no explanation before or after the JSON, no markdown code fences.',
  '',
  'If the change touches exactly ONE file with exactly one logical edit, output a single JSON object. Otherwise output a JSON ARRAY of these objects instead -- one per logically distinct edit, including MULTIPLE edits against the SAME file when the change has more than one independent part there (they apply in the order listed, each against the result of the one before it) -- do not cram unrelated edits into one object\'s find/replace just to keep the output to one item.',
  '',
  'Each object must be shaped like exactly ONE of these three forms:',
  '  {"mode": "create", "file": "relative/path/from/repo/root.js", "content": "full file content"}',
  '  {"mode": "edit", "file": "relative/path/from/repo/root.js", "find": "exact existing substring", "replace": "new substring"}',
  '  {"mode": "delete", "file": "relative/path/from/repo/root.js"}',
  '',
  'Example of a single-file change (illustrative only -- do not reuse this content, it is not from this repo):',
  '  {"mode": "edit", "file": "backend/utils/example.js", "find": "return value * 1.0;", "replace": "return value * 1.05;"}',
  '',
  'Example of a multi-file change:',
  '  [{"mode": "create", "file": "backend/utils/shared.js", "content": "..."}, {"mode": "edit", "file": "backend/utils/caller.js", "find": "...", "replace": "..."}]',
  '',
  '"find" must be an EXACT substring that appears in the real current file content shown in your plan above -- copy it character for character, do not paraphrase or reformat it, or the edit will fail to apply. "file" must be a real path relative to the repository root. Stay inside exactly the files and scope the plan named -- do not touch anything the plan did not call out, even if it looks related.',
  '',
  'If the finding is a false positive (the code is already correct, the concern is not actionable, or the change would be a no-op), do NOT output a file-change JSON object. Output exactly this single line instead: FALSE POSITIVE -- <one-line justification>. Do NOT output meta-commentary, hedging, or prose descriptions of code in place of the JSON; the only valid outputs are the file-change JSON described above or the FALSE POSITIVE line.',
].join('\n');

// 2026-08-26, Grimmethy: "how do we make that split happen the moment it realizes the
// scope is too large... should split it into smaller parts" -- root-caused live via
// arch-review-ac-4 (extract git vs. direct-write apply paths into separate functions):
// two attempts in a row either produced a disconnected fragment or correctly extracted
// ONLY the smaller half of the ask, because the full candidate genuinely doesn't fit
// safely into one atomic JSON edit for a model this size -- and there was no escape
// hatch other than silently under-delivering or retrying the exact same oversized ask
// until it exhausted. Modeled directly on adhoc-agentic-draft.js's own RESOLUTION:
// decompose (the identical problem for agentic adhoc tasks), adapted to this shape's
// JSON-only output contract instead of a free-text RESOLUTION line. local-draft.js
// detects this shape before critique (there's no diff to critique, same reasoning
// decompose already established); review-task.js judges it on completeness/coverage,
// not "does it contain code"; apply-task.js writes the sub-candidates back into the
// SAME candidates doc the original came from (reusing applyArchDiscoveryCandidates,
// the exact appender arch_discovery already uses) instead of applying a diff -- each
// sub-candidate then flows through the normal pickup loop on a later tick, small enough
// to land as one atomic edit on its own.
const candidateSplitInstructions = [
  'If the change above genuinely does not fit safely into one or a few JSON file-change objects -- e.g. it requires extracting multiple independent functions, updating call sites in several places, or otherwise more surface than a handful of edits can capture correctly in one atomic pass -- do NOT force it into an incomplete or fragile diff. Output this instead:',
  '',
  '{"mode": "split", "candidates": [',
  '  {"title": "...", "files": "comma, separated, paths", "problem": "...", "solution": "...", "benefits": "...", "dependsOn": null},',
  '  {"title": "...", "files": "comma, separated, paths", "problem": "...", "solution": "...", "benefits": "...", "dependsOn": 0}',
  ']}',
  '',
  'Requirements: at least 2 sub-candidates; together they must cover the FULL original scope with nothing dropped; each must be independently small enough to land as its own single JSON file-change object later, on its own; write each one as a real, self-contained Problem/Solution/Benefits write-up (a future drafting pass will only ever see the sub-candidate\'s own text, not this one). Do NOT use this escape hatch for anything that genuinely fits in the file-change JSON below -- splitting a change that didn\'t need it just adds review overhead for no reason.',
  '',
  '"dependsOn": if a sub-candidate can only be implemented correctly AFTER an earlier one in this SAME array has actually landed (e.g. it reads a field/function that earlier one creates), set it to that earlier candidate\'s 0-based position in the array (0 for the first candidate, 1 for the second, etc). Use null when a sub-candidate is independent -- do NOT chain unrelated candidates together just to be safe. A later sub-candidate naming a dependency will not be offered for drafting until the one it depends on has actually merged, so use this whenever the two are genuinely ordered, not just prose ("previously", "the AC-13a gate") that nothing downstream ever enforces.',
  '',
  'EVERY sub-candidate must be a concrete code change. NEVER emit a sub-candidate whose job is to read, inspect, confirm, document, or analyze the code first -- the full file content is already above, and the pass that implements each sub-candidate gets it too. "Understand / document the current structure", "identify the exact text", "record the current behaviour" and the like are NOT valid sub-candidates and will be rejected. If you cannot yet name the exact functions, lines, or identifiers a sub-candidate would touch, the split is not ready: output the single-diff file-change JSON below instead of a split.',
].join('\n');

// Sources whose candidates are ALREADY a decomposition and must never be re-split (a split
// just files more candidates of the same kind, which get re-split, forever). Reads the
// `noCandidateSplit` flag straight off the registration -- same pattern as
// isCandidateFulfillmentSource / isEmptyApprovalSource in local-draft.js.
function isNoCandidateSplitSource(source) {
  const entry = getRegisteredSource(source);
  return !!(entry && entry.noCandidateSplit);
}

// Whether the implement prompt tells the model a `{"mode":"split"}` answer exists. A noCandidateSplit source used to be told
// nothing about it (a doc-split of an already-decomposed candidate loops); now that its splits are ROUTED TO THE COORDINATOR HUB
// (applyCandidateSplitAsHub, agent-manager-hub-tasks plugin) the option is safe, and it must be OFFERED -- otherwise a candidate too big for one
// pass (PF function-length-fix-ac-2: four extractions) only reaches the hub if the model volunteers a shape it was never shown.
function offersCandidateSplit(source) {
  return !isNoCandidateSplitSource(source) || candidateSplitToHubEnabled();
}

// ---- Per-source plan-prompt builders ----

function archReviewPlanPrompt(task) {
  const ctx = task.promptContext;
  return [
    'You are drafting a plan for a narrow architecture-improvement change to this project.',
    '',
    `CANDIDATE: ${ctx.candidateId} -- ${ctx.title}`,
    '',
    'Full candidate write-up (Problem / Solution / Benefits, already vetted -- do not second-guess ' +
      'whether this is worth doing, only how to do it safely):',
    ctx.body,
    '',
    `Files involved: ${ctx.files.join(', ') || '(not specified -- infer from the write-up)'}`,
    '',
    'Write a numbered PLAN (no code) for EXACTLY this change and nothing broader -- do not expand ' +
      'scope to adjacent cleanup even if you notice something else that looks wrong nearby. State ' +
      'assumptions explicitly; say UNKNOWN rather than inventing facts not given above. If the ' +
      'write-up references a file you were not given the content of, say so instead of guessing ' +
      'its contents.',
  ].join('\n');
}

function archDiscoveryPlanPrompt(task) {
  const ctx = task.promptContext;
  const fileList = ctx.files.map((f) => `- ${f.path} (link-degree ${f.degree})`).join('\n');
  const fileContents = formatFileContents(ctx.files);
  return [
    'You are looking for real architectural friction in ONE community of files from this project.',
    '',
    `COMMUNITY: ${ctx.communityName} (id ${ctx.communityId})`,
    '',
    'Files in this community, most-connected first (full content included below):',
    fileList || '(none)',
    '',
    fileContents || '(no file content available)',
    '',
    'Candidates already proposed for OTHER communities (for context only -- do not duplicate an ' +
      'existing AC-NNN id, and do not comment on files outside the ones given above):',
    ctx.existingCandidatesTail || '(none yet)',
    '',
    'Write a numbered PLAN (no code) identifying 0 to 3 REAL architectural friction points visible ' +
      'in the files above -- shallow interfaces, missing locality, tight coupling, duplicated logic, ' +
      'or similar. It is fine and expected to find NOTHING if the files genuinely look reasonable -- ' +
      'a fabricated or generic-sounding issue is worse than an honest "no real friction found here." ' +
      'Do not comment on style, formatting, or anything outside these specific files.',
  ].join('\n');
}

// path_prefetch_resolve (hybrid path-prefetch design, 2026-08-16): the deterministic
// pass in path-prefetch.js already tried and failed to match this task's text against
// the project's file list (either nothing matched at all, or a keyword matched more than
// one file with no way to pick automatically) -- this is the smart fallback for exactly
// those cases, not a first attempt. Same "judgment call, not a code-change task" framing
// as unusedExportPlanPrompt/observabilityReviewPlanPrompt above (assemblePrompt's
// stable/volatile split), since this is reasoning about which real file(s) a note
// describes, not writing any code.
// Fix (2026-08-31, bra-1788142124203): when a prior draft attempt on this SAME task
// already produced a real plan (runPlanPass surfaces it as task._seedPlan from
// task.draftAttempts[].plan.text / task.lastGoodPlan), hand it to the plan pass as a
// starting point instead of cold-rolling from scratch every retry -- a reject-retry or
// cross-repo requeue otherwise regenerates each time and can trade a good plan for a stub.
// Verbatim lines that start with a principle id (P-n:) from the given strings, in order.
// Returns [] when texts is not an array.
function exactPrincipleLines(texts) {
  if (!Array.isArray(texts)) return [];
  const out = [];
  for (const text of texts) {
    for (const line of String(text == null ? '' : text).split('\n')) {
      if (/^P-\d+:/.test(line)) out.push(line);
    }
  }
  return out;
}

// Returns [] (no lines) when there is no seed and no exactLines. Kept as trailing lines so it never displaces
// the stable instruction text. exactLines (optional array of verbatim lines) renders under a heading after the seed block.
function seedPlanBlock(task, exactLines) {
  const seed = task && typeof task._seedPlan === 'string' ? task._seedPlan.trim() : '';
  const exact = Array.isArray(exactLines) ? exactLines : [];
  const exactBlock = exact.length ? ['', 'PRINCIPLE LINES (keep these verbatim in your plan):', '', ...exact] : [];
  if (!seed) return exactBlock;
  return [...seedBlockLines(seed), ...exactBlock];
}

function seedBlockLines(seed) {
  return [
    '',
    'A PRIOR attempt on this exact task already produced this plan:',
    '',
    seed,
    '',
    'Use it as your starting point. Review it against the CURRENT repository: fix anything repo-specific, wrong, or missing, and tighten each step to name real files/functions. Produce an improved numbered PLAN — do NOT start from scratch and do NOT just restate it unchanged.',
  ];
}

// Real repo content for the adhoc plan pass (2026-09-04) -- the files the task names plus a
// grep on its identifiers, built deterministically by plan-grounding.js. Trailing, like
// seedPlanBlock, so the stable instruction prefix is never displaced. [] when ungrounded.
function planGroundingBlock(task) {
  const g = task && typeof task._planGrounding === 'string' ? task._planGrounding.trim() : '';
  if (!g) return [];
  return [
    '',
    'REAL REPOSITORY CONTENT for this task (read/greped from the repo just now — this pass has NO tools, this is the only file content you get):',
    '',
    g,
    '',
    'Ground every file path, function name and line number in your PLAN in the content above. Cite `path:line` where the content shows the relevant code. Where you extrapolate beyond what is shown, say so explicitly ("assuming X — verify"). Do NOT name a path or symbol that does not appear above unless the step is to CREATE it.',
  ];
}

// Hub status grounding (2026-09-09, see hub-status-grounding.js's own header for the real
// incident this closes) -- [] for any non-decomposed task (the overwhelming majority).
function hubStatusGroundingBlock(task) {
  const g = task && typeof task._hubStatusGrounding === 'string' ? task._hubStatusGrounding.trim() : '';
  if (!g) return [];
  return ['', g];
}

// Gaps a plan-critique pass flagged in the PREVIOUS plan (component 4). Trailing, like
// seedPlanBlock. [] when there's no critique feedback.
function planCritiqueFeedbackBlock(task) {
  const gaps = task && Array.isArray(task._planCritiqueFeedback) ? task._planCritiqueFeedback : [];
  if (!gaps.length) return [];
  return [
    '',
    'A plan reviewer flagged these gaps in your PREVIOUS plan -- your revised PLAN must close every one:',
    ...gaps.map((g, i) => `${i + 1}. ${g}`),
  ];
}

// 2026-10-01 (brain dump #1667): a task that adds or changes a path that skips, dismisses, archives or short-circuits work gets a guidance block. Three of ten
// needs-work branches examined on 2026-09-30 added such a path and wrongly dropped real cases while their tests passed (a startup exemption checked ahead of a
// hot-path check; a gate that archived a genuine finding because its snippet lacked the loop header; a zero-result early exit whose streak key was the project tag,
// so it hit every project). The reviewer is told the same thing when the DIFF adds such a path (review-skip-paths.js); this is the drafter's half, shown BEFORE it
// writes. Triggered by the task's own title and request text, so an ordinary task's prompt is unchanged. Switch: AGENT_MANAGER_SKIPPATH_DRAFT_GUIDANCE=false.
const SKIP_PATH_TASK_RE = /\b(dismiss(?:al|ed|es|ing)?|archiv(?:e|ed|es|ing)|short-?circuit(?:s|ed|ing)?|early[- ]?exit(?:s|ed|ing)?|suppress(?:es|ed|ing)?|bypass(?:es|ed|ing)?)\b|\bfalse[- ]positives?\b|\bskip(?:s|ped|ping)? (?:the |any |all |it |them |tasks?|findings?|candidates?|work|cycle|review|draft)/i;
function skipPathDirective(task, stage) {
  if (process.env.AGENT_MANAGER_SKIPPATH_DRAFT_GUIDANCE === 'false') return [];
  const ctx = task && task.promptContext;
  const text = `${(task && task.title) || ''}\n${String((ctx && ctx.rawText) || '').slice(0, 3000)}`;
  if (!SKIP_PATH_TASK_RE.test(text)) return [];
  if (stage === 'implement') {
    return ['This task adds or changes a path that skips, dismisses or short-circuits work. The diff must include the test from your PLAN where the real case that path could wrongly drop still goes through, and every dismissal must leave a history line or a counter.', ''];
  }
  return [
    'This task adds or changes a path that skips, dismisses, archives or short-circuits work. Such paths have repeatedly dropped REAL cases in this pipeline while their tests passed: a startup exemption checked ahead of a hot-path check, a genuine finding dismissed because its snippet lacked the loop header, one project\'s zero-result streak early-exiting every project. Your PLAN must therefore: (1) name a real case the path could wrongly drop and say how the ordering or the key makes that case still go through (check the case you most want to protect FIRST; key any streak or dedup on what actually distinguishes cases); (2) include a test where that case still goes through, and list that test in CRITERIA; (3) say how every dismissal is recorded (a history event or a counter) so a wrongly dismissed case can be found.',
    '',
  ];
}

// A task that is already a piece of a split (or a Feature Forge piece) is never split again up front, so it is not asked for units.
function planUnitsBlock(task) {
  const ctx = (task && task.promptContext) || {};
  const isPiece = task.atomic || ctx.decomposedFrom || String(ctx.raisedFrom || '').startsWith('feature-forge:');
  return isPiece ? [] : PLAN_UNITS_LINES;
}

// Line counts and long functions of the files the task names (named-file-sizes.js), set just before the plan pass.
function adhocPlanSizeBlock(task) {
  const lines = task && Array.isArray(task._fileSizes) ? task._fileSizes : [];
  return lines.length ? ['', 'SIZES of the files this task names (read from the repo just now):', ...lines.map((l) => `- ${l}`)] : [];
}

function adhocPlanPrompt(task) {
  const ctx = task.promptContext;
  // 2026-09-06: a brain_dump_sort-spawned task (promptContext.brainDumpEntryId) is
  // "implement this research finding/design option" -- fundamentally more open-ended
  // than a typical concrete-bug-fix adhoc task ("fix this specific thing"). Root-caused
  // live: 19 of these blocked "Plan pass degenerate: truncated" with 0 visible chars on
  // ALL 3 internal retries, regardless of rawText length -- think:true reasoning
  // apparently indulges extensively on the open-ended "how would I even approach this"
  // question before ever emitting visible plan text. This directive doesn't remove the
  // ambiguity (a real design decision may still be needed), it just asks for the
  // model's best concrete first cut instead of an unbounded survey of the possibility
  // space -- paired with a real numPredict increase for this same task shape
  // (local-draft.js's callPlan) so there's also more room even when it doesn't help.
  const brainDumpDirective = (ctx && ctx.brainDumpEntryId)
    ? ['This task originated from a captured research finding or design recommendation, not a concrete bug report -- it may describe an IDEA rather than a fully-specified change. Do not exhaustively survey every possible approach: pick the most direct, concrete first step the finding itself suggests and plan THAT. If it genuinely cannot be scoped into one plan without a human decision, say so plainly and stop -- do not keep reasoning in search of a perfect scope.', '']
    : [];
  // File-decompose move child (2026-09-07, Grimmethy: "I'd like to see the outputs
  // becoming more efficient" -- root-caused live via degenerate-audit.log: a script-
  // extract move's rawText already names every symbol with its exact line number plus a
  // full procedure and validation commands, then this same prompt still asks for "a
  // numbered, actionable PLAN" on top of it. This task's own real numbers: 6 separate
  // draft cycles, every single plan-pass attempt hit doneReason:"length" even after
  // escalating num_predict 1400 -> 2800 -> 5600 -- the model kept re-deriving/re-listing
  // a step per symbol instead of treating the already-complete spec as, in fact, already
  // complete. (The .html/script-extract subset of this same task shape now has a true
  // zero-model-call path -- see local-draft.js's tryDeterministicScriptExtractEdit and
  // decompose-move-determinism-backfill.js -- this directive is what's left for every
  // move that ISN'T eligible for that: a flask-blueprint/.py move, or a script-extract
  // move whose symbols don't (yet) all resolve unambiguously.)
  const decomposeMoveDirective = (ctx && typeof ctx.decomposedFrom === 'string' && ctx.decomposedFrom.startsWith('file-decompose-hub-') && ctx.newFile)
    ? ['This is a file-decompose MOVE task: the request above already fully specifies what to move, where each piece is, and how to validate it -- it is a mechanical relocation, not a design question. Do NOT re-derive or re-list a step per symbol/line number; the request already has that. Write a SHORT plan (2-5 lines: confirm the approach, name anything the request leaves genuinely ambiguous) and go straight to CRITERIA. "Follow the move procedure above verbatim; validate with the stated commands" is a complete, correct plan on its own.', '']
    : [];
  return [
    'You are drafting a plan for this one-off task submitted directly by a human or an orchestrating agent.',
    '',
    `Title: ${task.title}`,
    '',
    requestJson(ctx),
    '',
    ...brainDumpDirective,
    ...decomposeMoveDirective,
    ...skipPathDirective(task, 'plan'),
    ONE_REPLY_RULE,
    'Write a numbered, actionable PLAN.',
    'PATH RULES: For every NEW file the plan will create, label it as a create target in the exact form ``create `<path>` `` (for example ``create `src/new-module.js` ``). Before citing any EXISTING path in the plan, check it against the repository content in this prompt; if nothing here shows it exists, say \'assuming it exists - verify\', or label it as a create target if the task creates it.',
    GIT_OWNERSHIP_RULE,
    WHOLE_SUITE_RULE,
    POLL_PLAN_LINES,
    IO_PLAN_LINES,
    'IMPORTANT: This promptContext\'s shape is NOT standardized. Treat anything not explicitly stated in it as unknown — do not assume a field exists just because a similar-sounding one appeared in another kind of task.',
    ...statedAcceptanceBlock(task),
    '',
    ...planUnitsBlock(task),
    'The draft sandbox has no browser, no running dashboard or other live service, and no network, so a check that needs any of them cannot be run during the draft. A CRITERION is something a repo command can show: a unit test of rendered HTML or CSS, a route test through the test client, or a grep. A live check (a browser, a running server, a deployed URL) goes on its own line starting with the literal "AFTER MERGE:" and is NOT a criterion; put those lines after the last CRITERIA bullet, never between bullets.',
    'End your PLAN with a line "CRITERIA:" followed by 2-5 bullets, each a concrete, checkable definition of done for this task that a repo command can show (a unit test, a route test through the test client, a grep that would pass, or a file that would contain X). Every bullet must meet that rule. These are what the implementation and the review will be held to.',
    'Write each criterion as BEHAVIOUR: it states what the code does, and it is checked by running tests in this repo (a grep or a file check is enough when the request changes only comments, docs or config). A criterion must not require a grep for an identifier name (a function, test or constant) that the request did not specify; if the request names no identifier, describe the behaviour instead. Every criterion must come from a sentence of the request. When the request asks to remove, rename or replace something, a "no match" grep for it over the whole files is the right check; otherwise a "no match" grep is about the lines the change ADDS, because the file may have held a match before. A criterion must be checkable by a test in this repo: not by another repo\'s command, not by a live page.',
    WHOLE_SUITE_RULE,
    ...seedPlanBlock(task, exactPrincipleLines([task && task.promptContext && task.promptContext.rawText])),
    ...planCritiqueFeedbackBlock(task),
    ...adhocPlanSizeBlock(task),
    ...planGroundingBlock(task),
    ...hubStatusGroundingBlock(task),
  ].join('\n');
}

// research_task never had a plan template registered here -- local-draft.js's main loop
// unconditionally calls buildPlanPrompt() before checking task.domain (the domain==='research'
// branch that skips straight to research-agentic-draft.js's own WebSearch/WebFetch call only
// kicks in at the IMPLEMENT stage, further down), so every research task fell through to
// genericFallbackPlanPrompt's throw and died on its very first tick, forever (found live
// 2026-08-17: 3 research tasks retried and failed identically every tick, up to 6+ hours).
//
// 2026-08-25, second incident, same underlying task type: this plan pass used to be
// "intentionally throwaway" (no tool access, output never even read by the implement
// pass) -- confirmed to be a REAL problem, not just an unused nicety, on a real blocked
// research_task (Toregem BioPharma tooth-regrowth trial lookup): with nothing to check
// itself against, the plan pass invented a plausible-looking-but-fake clinical trial
// registry ID and site before any real research had happened. That fabrication then
// leaked into review as ground truth (buildVerdictPrompt hands the reviewer
// task.planResponse directly, unconditionally, for every source), and three straight
// implement attempts got rejected for "failing" to reproduce a record that never
// existed -- no amount of redrafting implement could have fixed a bad premise living one
// stage upstream. Now grounded the same way draftResearchImplement() already is: given
// real WebSearch/WebFetch tool access (see local-draft.js's own research-domain branch
// wiring this in), and explicitly instructed to verify before stating anything specific.
// Prompt assembly: stable (identity/rules) block first, volatile (per-task) block last --
// agent-engine's prompt-assembler.ts pattern (project idea shortlist, 2026-07-26),
// adapted here. Putting ALL static instructional text in one contiguous leading block,
// with every dynamic per-task value strictly after it, maximizes the shared prefix across
// repeated calls of the same task type -- a caching-aware backend (Ollama keeps a
// KV-cache keyed on matching leading tokens) can reuse that prefix's computation instead
// of reprocessing identical instructions from scratch on every single call. The old
// convention interleaved static instructions before AND after the dynamic block (e.g.
// "Write a numbered PLAN..." used to come after the file/rule details), which broke
// prefix-sharing the moment any dynamic content appeared -- nothing after that point
// could ever match a prior call's tokens exactly, no matter how similar the instructions
// were. Not yet applied to every prompt builder in this file -- rolled out first to the
// two "judgment call" plan prompts below as the initial adoption of the pattern.
function unusedExportPlanPrompt(task) {
  const ctx = task.promptContext;
  const stable = [
    'This is a judgment call, NOT a code-change task (yet). Determine whether the flagged symbol (defined in the given file, both shown below) is genuinely dead code or a false positive.',
    'Write a numbered PLAN that is actually a REASONED VERDICT:',
    '- "GENUINE -- here\'s why this export is really unused and safe to remove"',
    '- "FALSE POSITIVE -- here\'s why the low call-site count is misleading (e.g. barrel/re-export pattern the grep can\'t see)"',
    '- "UNCERTAIN -- here\'s what would need to be checked that isn\'t given here"',
    'Do not default to removing without engaging with architectural patterns like factory/strategy where duplicate-looking names are correct by design.',
  ];
  const volatile = [
    `Symbol: ${ctx.symbol}`,
    `Defined in: ${ctx.definedIn}`,
    '',
    'CALL SITES FOUND:',
    ctx.callSites && ctx.callSites.length > 0 ? JSON.stringify(ctx.callSites, null, 2) : '(none found)',
    '',
    'NOTE (verbatim from task source):',
    ctx.note || '',
  ];
  return assemblePrompt(stable, volatile);
}

// Structured, two-outcome shape (2026-09-24, mirroring function_length_review's own
// review/fix split): a GENUINE verdict now produces a real, vetted `### AC-NNN` candidate
// -- dead_code_fix (the consumer) turns it into an actual removal diff. Before this, the
// verdict was thrown away entirely (applyVerdictOnly never wrote it anywhere), so even a
// confident "safe to remove" call had nowhere to go. FALSE POSITIVE/UNCERTAIN stay a plain
// recorded prose verdict, unchanged -- there's genuinely nothing to remove in those cases.
function unusedExportImplementPrompt(task, planText) {
  const ctx = task.promptContext;
  return [
    'Your plan above is the final REASONED VERDICT for this dead-code candidate in OUR OWN project.',
    '',
    planText,
    '',
    'If the verdict is FALSE POSITIVE or UNCERTAIN: write ONE short paragraph (2-4 sentences) recording why, for a human to read later. Plain prose only -- no JSON, no code fence, no "steps", no candidate block.',
    '',
    'If the verdict is GENUINE: write ONE removal candidate for it, in EXACTLY this format (must match this parser exactly or it cannot be consumed downstream):',
    '',
    '### AC-NNN · Title',
    'Strength: Strong',
    `Files: ${ctx.definedIn || '(the file this export is defined in)'}`,
    '',
    'Problem:',
    'A paragraph describing why this export is genuinely dead code, grounded in the call-site search you were given above.',
    '',
    'Solution:',
    `A paragraph describing exactly what to remove: the export itself in ${ctx.definedIn || '(its file)'}, and -- if any of the call sites shown above turn out to be real references rather than false matches (e.g. a comment, a string, an unrelated identically-named symbol) -- each one, by file and line. Scoped to exactly this symbol, nothing broader.`,
    '',
    'Benefits:',
    'A paragraph describing what improves once removed (less surface area, no misleading unused code for a future reader to puzzle over).',
    '',
    '(Pick an AC-NNN number that looks reasonable; the harness re-derives the real one deterministically regardless of what you write here.)',
  ].join('\n');
}

// project_search's plan pass has a different JOB than every other source's plan pass: it
// doesn't plan a change, it proposes SEARCH QUERIES for the harness to execute against
// GitHub/Hugging Face between plan and implement (see local-worker.ps1's project_search
// branch and project-search-fetch.js). The local model has no internet access, so this is the one
// place its judgment actually adds value in this source's pipeline -- picking good queries
// from project context is a reasoning task, not something worth hardcoding as keyword
// extraction (see ADR-0018).
function projectSearchPlanPrompt(task) {
  const ctx = task.promptContext;
  const knownList = ctx.knownUrls && ctx.knownUrls.length > 0
    ? ctx.knownUrls.map((u) => `- ${u}`).join('\n')
    : '(none logged yet)';
  return [
    `You are looking for open-source projects (GitHub repos, Hugging Face models/datasets) that could inform or feed into the project "${ctx.projectTag}".`,
    '',
    'PROJECT CONTEXT (its own CONTEXT.md and/or CLAUDE.md, verbatim):',
    ctx.projectDocs,
    '',
    'Leads ALREADY LOGGED (do not propose queries aimed at re-finding these specific things):',
    knownList,
    '',
    'Propose 1 to 3 SHORT SEARCH QUERIES (a few words each, like you would type into a search box) ' +
      'that could surface genuinely useful external projects for this specific project -- not generic ' +
      'terms, and not just an echo of dependency names already in use. Think about what real gap or ' +
      'recurring need this project has, based on the context above.',
    '',
    'Output EXACTLY this format, one query per line, nothing else:',
    'QUERY: <search terms>',
    'QUERY: <search terms>',
  ].join('\n');
}

// ---- Per-source implement-prompt builders (unused_export has no dedicated implement
// branch -- it falls through to the generic fallback, so it intentionally gets NO
// buildImplementPrompt registered below) ----

// Grounding fix (2026-08-21, see task-sources.js's nextCandidateFulfillmentTask header for
// the full incident this closes): fetchedFiles is real, freshly-read file content for
// every path the candidate's own "Files:" line named -- a file that doesn't exist (a
// candidate proposing something brand-new, or a stale path) is simply absent from the
// list, not an error. Before this, the implement pass for arch_review/arch_import_review/
// observability_fix/performance_fix/backlog_fulfillment had NOTHING but the candidate's
// own prose write-up to work from -- confirmed live: a real task fabricated a plausible-
// looking `find` string that matched nothing in the actual file, because it was never
// shown the file at all.
function archReviewImplementPrompt(task, planText) {
  const ctx = task.promptContext;
  const fetched = ctx.fetchedFiles || [];
  const namedButMissing = (ctx.files || []).filter((f) => !fetched.some((ff) => ff.path === f));
  return [
    'Earlier you wrote this PLAN for a narrow architecture-improvement change:',
    '',
    planText,
    '',
    `The corrected plan is for: ${ctx.candidateId} -- ${ctx.title}.`,
    '',
    fetched.length > 0
      ? `Real, current content of the file(s) this candidate named (this is the ONLY source of truth for what the file actually contains right now -- the plan/candidate write-up above may be stale or approximate; this is not):\n\n${formatFileContents(fetched)}`
      : '(none of the file(s) this candidate named could be read -- see the note below before assuming why.)',
    '',
    namedButMissing.length > 0
      ? `NOTE: ${namedButMissing.join(', ')} named by this candidate could not be read (does not exist at that path, or is outside the repo). If your plan calls for creating this file, use mode "create". If your plan assumed this file already exists and you cannot proceed without seeing its real content, output the empty string instead of guessing at content you were never shown.`
      : '',
    '',
    'Ground every "find" value in the real file content shown above, character for character -- never in your own memory of the plan or candidate write-up. If the real content above does not actually contain what the plan assumed, the plan was wrong about the file\'s current state; do not force a `find` that only approximately matches.',
    '',
    // Deterministic one-level pre-split (2026-09-02): the reader (nextCandidateFulfillmentTask)
    // sets mustPreSplit for a candidate spanning >=2 files or >=3 numbered steps -- more
    // than the local model lands in one diff. Here it is REQUIRED to split, not offered the
    // choice. Its sub-candidates come back stamped Split-Depth: 1 and can never be pre-split
    // again (hard recursion stop), so the earlier "re-split forever" failure cannot recur.
    ctx.mustPreSplit
      ? `This candidate is too broad to land as one diff -- it ${(ctx.files || []).length >= 2 ? `spans ${ctx.files.length} files (${ctx.files.join(', ')})` : 'lays out several independent edit steps'}. You MUST decompose it. Output ONLY a {"mode": "split", ...} response -- do NOT attempt a single file-change diff.\n\n${candidateSplitInstructions}\n\nEach sub-candidate must touch ONE file and one logical concern, and be listed in the order it must be applied (if a later sub-candidate depends on code an earlier one adds, say so in its Problem). At least 2, covering the full original scope.`
      : (offersCandidateSplit(task.source) ? candidateSplitInstructions : null),
    ctx.mustPreSplit || !offersCandidateSplit(task.source) ? null : '',
    ctx.mustPreSplit ? null : groupBJsonInstructions,
  ].filter((l) => l !== null).join('\n');
}

function archDiscoveryImplementPrompt(task, planText) {
  return [
    'Earlier you wrote this PLAN identifying architectural friction points (or none) in one community of files:',
    '',
    planText,
    '',
    'Now write ONLY the final candidate write-up(s) for the friction points your plan identified -- ' +
      '0 to 3 of them. If your plan found no real issues, output the empty string and nothing else; ' +
      'do not invent a candidate to have something to show.',
    '',
    'Each candidate MUST use exactly this format (this must match your project\'s architecture-' +
      'candidates doc\'s existing convention exactly, or it cannot be consumed downstream):',
    '',
    '### AC-NNN · Title',
    'Strength: Strong',
    'Files: comma, separated, file, paths',
    'Snippet:',
    '```',
    '(REQUIRED: 8-20 lines copied VERBATIM from the file content you were shown for this community -- the exact code the friction is about, character for character, not paraphrased)',
    '```',
    '',
    'Problem:',
    'A paragraph describing the friction.',
    '',
    'Solution:',
    'A paragraph describing the fix.',
    '',
    'Benefits:',
    'A paragraph describing what improves.',
    '',
    '(Strength may instead be "Worth exploring" or "Speculative" if you are less confident.) ' +
      'Pick an AC-NNN number higher than any AC-NNN id already visible in the "Candidates already ' +
      'proposed for OTHER communities" section of your plan\'s input, so it does not collide with an ' +
      'existing one.',
  ].join('\n');
}

// deep_dive (ADR-0019) reuses arch_discovery's pre-fetched-community-context shape (see
// nextDeepDiveTask() in task-sources.js) but asks a different question: not "is this code
// architecturally sound" but "what here is worth taking for agent-manager itself." Modeled
// directly on archDiscoveryPlanPrompt/archDiscoveryImplementPrompt above -- same pre-fetch
// constraint (no live exploration), different judgment and output contract.
// 2026-11-02 (stalled-task loop: 50 arch_import tasks in the storyforge/sceneforge/questforge pipelines whose rationale was written about agent-manager, 11 fresh questforge arch_import tasks blocked
// with zero harness hits, 19 storyforge/sceneforge deep_dive tasks blocked empty): the deep_dive and arch_import prompts named "agent-manager" as the target project whatever pipeline they ran in.
// The label is the consumer project this pipeline serves: promptContext.consumerProject when a source stamped it, else the basename of the pipeline's repoRoot, else agent-manager. In
// agent-manager's own pipeline the text is byte-identical to before (the description clause is kept only for the default).
const DEFAULT_CONSUMER = 'agent-manager';
function consumerLabel(task) {
  const pc = (task && task.promptContext) || {};
  if (typeof pc.consumerProject === 'string' && pc.consumerProject.trim()) return pc.consumerProject.trim();
  try {
    const root = require('./config.js').getConfig().repoRoot;
    const base = root ? require('path').basename(String(root)) : '';
    if (base) return base;
  } catch { /* no config in this context (a unit test, a CLI): the default */ }
  return DEFAULT_CONSUMER;
}

function deepDivePlanPrompt(task) {
  const ctx = task.promptContext;
  const P = consumerLabel(task);
  const fileList = ctx.files.map((f) => `- ${f.path} (link-degree ${f.degree})`).join('\n');
  const fileContents = formatFileContents(ctx.files);
  const fileCount = ctx.files.length;
  return [
    `You are reading ONE community of files from an external open-source project ("${ctx.projectName}"), looking for anything concretely useful to a DIFFERENT project called "${P}"${P === DEFAULT_CONSUMER ? ' (a local-LLM-driven task pipeline: drafting/review/apply queue, local-model-based workers, majority-vote review gates)' : ''}.`,
    '',
    `COMMUNITY: ${ctx.communityName} (id ${ctx.communityId}, from ${ctx.projectName})`,
    '',
    'Files in this community, most-connected first (full content included below):',
    fileList || '(none)',
    '',
    fileContents || '(no file content available)',
    '',
    `Write a numbered PLAN (no code) identifying 0 to ${fileCount} specific things in the files above that are worth a verdict for ${P}: a pattern to use close to as-is, an idea worth adapting to ${P}'s own context, or something plausible-looking that turns out not to apply and should be explicitly marked to ignore (with why). Pick the ${fileCount} MOST worth flagging if more genuinely qualify -- do not pad the count. It is fine and expected to find NOTHING worth flagging if this community genuinely has nothing relevant -- a fabricated or generic-sounding item is worse than an honest "nothing useful here." Do not comment on files outside the ones given above, and do not describe what the code does in general -- describe specifically what ${P} could take from it, or why it does not apply.`,
    '',
    'When you cite a file, copy its path EXACTLY as it appears in the "Files in this community" list above (e.g. if the list shows "python/packages/autogen-ext/src/foo/_bar.py", cite that whole string, not a shortened guess like "src/foo/_bar.py") -- a downstream fact-check resolves your citation against the real repo, and a shortened or paraphrased path resolves to nothing and reads as fabrication even when the underlying claim is accurate.',
  ].join('\n');
}

// arch_import (ADR-0020, docs/arch-import-pipeline.md): closes the loop project_search
// and deep_dive started. deep_dive already rated this item Use/Adapt against a real
// external project's files; arch_import's job is narrower -- find out where in
// agent-manager's OWN code this idea would actually land, then draft a real,
// agent-manager-grounded candidate. Same two-call shape as project_search (plan proposes
// search terms the local model itself can't run, the harness runs them, implement gets real
// results) but searching agent-manager's own repo instead of GitHub/Hugging Face -- see
// local-worker.ps1's arch_import branch and arch-import-fetch.js.
function archImportPlanPrompt(task) {
  const ctx = task.promptContext;
  const P = consumerLabel(task);
  return [
    `You are looking at ONE finding a previous deep-dive pass already made about an external project ("${ctx.sourceProject}"), rated ${ctx.rating} for ${P}:`,
    '',
    `TITLE: ${ctx.itemTitle}`,
    `SOURCE FILES (in ${ctx.sourceProject}): ${ctx.itemFiles || '(none given)'}`,
    `RATIONALE: ${ctx.itemRationale}`,
    '',
    `Propose 1 to 3 SHORT search terms (function/variable/file names, or a few-word phrase) likely to find WHERE in ${P}'s own codebase this idea would actually apply -- e.g. an existing config module it could extend, or a pattern it would replace or sit alongside. Think about what ${P} concept this maps to, not just keywords from the finding above.`,
    '',
    'Output EXACTLY this format, one query per line, nothing else:',
    'QUERY: <search terms>',
    'QUERY: <search terms>',
  ].join('\n');
}

function archImportImplementPrompt(task, planText) {
  const ctx = task.promptContext;
  const P = consumerLabel(task);
  const hits = ctx.harnessHits || [];
  const files = ctx.harnessFiles || [];
  const hitsText = hits.length > 0
    ? hits.map((h) => `- ${h.file}:${h.line} (query "${h.query}"): ${h.text}`).join('\n')
    : `(no matches -- the searches found nothing in ${P}'s own code)`;
  const filesText = files.length > 0
    ? formatFileContents(files)
    : '(no file content fetched)';
  const fileList = files.length > 0
    ? files.map((f) => f.path).join(', ')
    : '(none)';
  return [
    `Earlier you proposed search terms to find where this deep-dive finding applies in ${P}'s own code:`,
    '',
    planText,
    '',
    `ORIGINAL FINDING (from ${ctx.sourceProject}, rated ${ctx.rating}): ${ctx.itemTitle} -- ${ctx.itemRationale}`,
    '',
    `The harness ran those searches against ${P}'s OWN repo. Real matches:`,
    '',
    hitsText,
    '',
    'FILES YOU MAY REFERENCE (these are the ONLY file paths you may cite, create, or import -- nothing else):',
    '',
    fileList,
    '',
    'Full content of the matched file(s):',
    '',
    filesText,
    '',
    `Now write ONE architecture-import candidate grounded in the REAL ${P} files above. HARD RULE: you MUST NOT name, reference, create, or import any file path that does not appear verbatim in the FILES YOU MAY REFERENCE list above -- those files are the ONLY files you may reference, and citing a file outside that list is a hard violation that will be rejected outright. If no file in that list is a valid adaptation target for this finding, respond with exactly the single line:`,
    'no real file to adapt',
    'and nothing else -- no other text, no partial implementation, no placeholder path, no fabricated filename. That line is a terminal, successful no-op: do not force a candidate onto files that do not actually fit.',
    '',
    'The candidate MUST use exactly this format (this must match the parser exactly or it cannot be consumed downstream):',
    '',
    '### AC-NNN · Title',
    'Strength: Strong',
    `Source: ${ctx.sourceProject} — "${ctx.itemTitle}"`,
    `Files: comma, separated, ${P}, file, paths (from the real matches above)`,
    'Snippet:',
    '```',
    '(REQUIRED: 8-20 lines copied VERBATIM from the Full content of the matched file(s) above -- the exact code the finding applies to, character for character, not paraphrased)',
    '```',
    '',
    'Problem:',
    `A paragraph describing the friction in ${P}'s own code, grounded in the real files above.`,
    '',
    'Solution:',
    `A paragraph describing the fix, informed by (but adapted for ${P}, not copied verbatim from) the original finding.`,
    '',
    'Benefits:',
    'A paragraph describing what improves.',
    '',
    '(Strength may instead be "Worth exploring" or "Speculative" if you are less confident.) Pick an AC-NNN number that looks reasonable; the harness re-derives the real one deterministically regardless of what you write here.',
  ].join('\n');
}

// pipeline_self_audit (2026-08-20, Grimmethy: "Is pipeline self audit dependent entirely
// on using the claude subscription? If so, change it to rely on the reasoning model
// itself, even if local"): same two-call shape as arch_import immediately above (plan
// proposes search terms the local model can't run itself, the harness greps agent-manager's own
// repo, implement gets real results) -- but unlike arch_import, this writes a REAL diff
// directly (groupBJsonInstructions, same as archReviewImplementPrompt) rather than a
// candidate for a separate fulfillment stage, since the goal here is closing the loop
// end-to-end on the local model with no second stage and no Claude dependency at all.
// pipeline_health_audit (2026-08-24, Grimmethy: "that going looking needs to be an
// automated process. A task that happens just like any other hygiene task") -- same
// two-call harness-search shape as pipeline_self_audit right above (arguably worth
// consolidating into one shared helper someday; kept as its own explicit copy for now,
// consistent with how staleness_audit's identical branch was added the same way). The
// evidence here comes from pipeline-health-audit.js's live process/queue/log inspection
// instead of a blocked-task cluster -- a live-system incident (a broken model profile,
// orphaned processes holding a lock, a masked bash error) rather than a code-only bug a
// blocked-task pattern could point at, so the plan explicitly asks for BOTH: real code
// investigation AND an assessment of whether the anomaly is still ongoing right now.
function pipelineHealthAuditImplementPrompt(task, planText) {
  const ctx = task.promptContext;
  const hits = ctx.harnessHits || [];
  const files = ctx.harnessFiles || [];
  const hitsText = hits.length > 0
    ? hits.map((h) => `- ${h.file}:${h.line} (query "${h.query}"): ${h.text}`).join('\n')
    : '(no matches -- the searches found nothing in this pipeline\'s own code)';
  const filesText = files.length > 0
    ? formatFileContents(files)
    : '(no file content fetched)';
  return [
    'Earlier you proposed search terms to find the pipeline code behind this anomaly:',
    '',
    planText,
    '',
    'ORIGINAL EVIDENCE:',
    ctx.evidenceText,
    '',
    'The harness ran those searches against THIS PIPELINE\'S OWN repo. Real matches:',
    '',
    hitsText,
    '',
    'Full content of the matched file(s):',
    '',
    filesText,
    '',
    'If the real matches above clearly show a root cause worth fixing, write ONE small, safely-scoped fix for it -- grounded ONLY in the real file content shown above, never a guessed or invented file/line/symbol. Stay inside exactly the anomaly the evidence points at; do not expand scope to adjacent cleanup even if something else nearby looks wrong. If the anomaly looks like a transient/already-resolved hiccup rather than a real code bug (e.g. a since-restarted daemon, a since-cleared lock), or the searches did not find anything that clearly explains it, output the empty string and nothing else -- do not force a change onto files you have not actually seen grounded content for, and do not "fix" something that already fixed itself.',
    '',
    groupBJsonInstructions,
  ].join('\n');
}

// ui_visibility_audit (2026-08-24, Grimmethy: "How do we look for functions and code
// that should have a display in the ui?") -- same two-call harness-search shape as
// pipeline_health_audit right above. The evidence here is a route with no reference in
// any scanned frontend source file, which the implement pass must actively distinguish
// from "deliberately not a dashboard concern" (confirmed live on this exact codebase:
// /api/ping and /api/alerts's own docstrings say they're the companion Android app's
// endpoints, not this dashboard's) before treating it as a real gap.
function uiVisibilityAuditImplementPrompt(task, planText) {
  const ctx = task.promptContext;
  const hits = ctx.harnessHits || [];
  const files = ctx.harnessFiles || [];
  const hitsText = hits.length > 0
    ? hits.map((h) => `- ${h.file}:${h.line} (query "${h.query}"): ${h.text}`).join('\n')
    : '(no matches -- the searches found nothing in this pipeline\'s own code)';
  const filesText = files.length > 0
    ? formatFileContents(files)
    : '(no file content fetched)';
  return [
    'Earlier you proposed search terms to find the route(s) this candidate finding points at:',
    '',
    planText,
    '',
    'ORIGINAL EVIDENCE:',
    ctx.evidenceText,
    '',
    'The harness ran those searches against THIS PIPELINE\'S OWN repo. Real matches:',
    '',
    hitsText,
    '',
    'Full content of the matched file(s):',
    '',
    filesText,
    '',
    'First, using ONLY the real matched content above, decide whether this route is genuinely a dashboard gap or deliberately not a dashboard concern (read its docstring/comments -- a route documented as serving a different client, an internal-only endpoint, or a health check is NOT a gap). If it is deliberately non-dashboard, output the empty string and nothing else -- do not force a UI change onto a route that was never meant to have one. If it genuinely looks like backend logic a human would want to see and there is enough grounded context to know what to build, write ONE small, safely-scoped addition to the dashboard template that surfaces it -- grounded ONLY in the real file content shown above. If the route looks like a real gap but you cannot tell what the display should look like from the grounded content alone, output the empty string and nothing else rather than guessing at a UI design.',
    '',
    groupBJsonInstructions,
  ].join('\n');
}

function pipelineSelfAuditImplementPrompt(task, planText) {
  const ctx = task.promptContext;
  const hits = ctx.harnessHits || [];
  const files = ctx.harnessFiles || [];
  const hitsText = hits.length > 0
    ? hits.map((h) => `- ${h.file}:${h.line} (query "${h.query}"): ${h.text}`).join('\n')
    : '(no matches -- the searches found nothing in this pipeline\'s own code)';
  const filesText = files.length > 0
    ? formatFileContents(files)
    : '(no file content fetched)';
  return [
    'Earlier you proposed search terms to find the pipeline code behind this failure pattern:',
    '',
    planText,
    '',
    `FAILURE SIGNATURE: ${ctx.signature} (${ctx.taskCount} tasks failing this way)`,
    '',
    'The harness ran those searches against THIS PIPELINE\'S OWN repo. Real matches:',
    '',
    hitsText,
    '',
    'Full content of the matched file(s):',
    '',
    filesText,
    '',
    'If the real matches above clearly show the root cause, write ONE small, safely-scoped fix for it -- grounded ONLY in the real file content shown above, never a guessed or invented file/line/symbol. Stay inside exactly the bug the evidence points at; do not expand scope to adjacent cleanup even if something else nearby looks wrong. If the searches did not find anything that clearly explains this failure pattern, output the empty string and nothing else -- do not force a change onto files you have not actually seen grounded content for.',
    '',
    groupBJsonInstructions,
  ].join('\n');
}

// staleness_audit (2026-08-22, Grimmethy: "Build it now" -- see staleness-audit.js's own
// header for the full spec): same two-call harness-grounded shape as pipeline_self_audit
// immediately above (plan proposes search terms, the harness greps agent-manager's own
// repo, implement gets real results) -- but the goal here is different: pipeline_self_audit
// writes a real diff to FIX a systemic bug; this writes an ADVISORY REPORT recommending
// whether a specific stale/likely-fabricated blocked task is still worth pursuing. No
// groupBJsonInstructions -- there is no diff to produce, and apply-task.js's own
// applyVerdictOnly (same as unused_export/observability_review) is what actually "applies"
// this: it never writes anything, just records the verdict text and marks the task done.
function stalenessAuditImplementPrompt(task, planText) {
  const ctx = task.promptContext;
  const hits = ctx.harnessHits || [];
  const files = ctx.harnessFiles || [];
  const hitsText = hits.length > 0
    ? hits.map((h) => `- ${h.file}:${h.line} (query "${h.query}"): ${h.text}`).join('\n')
    : '(no matches -- the searches found nothing in this repo)';
  const filesText = files.length > 0
    ? formatFileContents(files)
    : '(no file content fetched)';
  return [
    'Earlier you proposed search terms to check whether an old blocked task\'s concern still holds:',
    '',
    planText,
    '',
    `ORIGINAL FLAGGED TASK (${ctx.originalTaskId}), flagged because: ${(ctx.reasons || []).join(', ')}`,
    '',
    ctx.evidenceText,
    '',
    'The harness ran those searches against THIS repo\'s CURRENT real content. Real matches:',
    '',
    hitsText,
    '',
    'Full content of the matched file(s):',
    '',
    filesText,
    '',
    'Write a short report (a few sentences, not a diff) covering exactly these three things, grounded ONLY in the real evidence above -- never a guessed or invented file/line/claim:',
    '1. Does the original concern still hold against current repo state, or has it already been resolved by other work?',
    '2. If the original task was flagged for repeated fabrication, does the evidence above suggest its claims were genuinely ungrounded, or does it hold up after all?',
    '3. An explicit RECOMMENDATION: either "archive" (the concern is resolved or was never grounded) or "worth a fresh investigation" (the concern still looks real and unaddressed) -- with one sentence of reasoning.',
    '',
    'Your RECOMMENDATION here has a real, automatic effect once this report passes review: "archive" moves the ORIGINAL flagged task out of the active queue for good; "worth a fresh investigation" takes no action at all and leaves it exactly as it is. This is no longer a human double-checking your read before anything happens -- get it right the first time.',
    '',
    'To recommend "archive" you MUST show one of these, concretely, from the evidence above -- NOT a vague "this is probably handled somewhere":',
    '  (a) name the specific commit (a real hash) that implemented what the original task asked for -- it will be fact-checked; or',
    '  (b) show the CURRENT code covers EVERY concrete thing the original task names -- each UI element, endpoint, data field, file, observable behavior -- each with a real file:symbol. A feature with a similar NAME that acts on a DIFFERENT object (e.g. a toggle that gates data vs. a request about images) is NOT resolution, and neither is "loosely-related code exists."',
    'A task flagged for repeated fabrication or exhausted retries means the PIPELINE could not build it -- that alone is never grounds to archive; it is only "already resolved" if (a) or (b) genuinely holds. If the evidence is thin or ambiguous, or the searches found nothing that pins this down, recommend "worth a fresh investigation." When uncertain, the safe default is "worth a fresh investigation," never "archive."',
  ].join('\n');
}

// second_brain_opportunities (2026-09-02, Second Brain note "second-brain-recurring-
// sweep.md") -- unlike stalenessAudit*/pipelineForensics* above, this source needs no
// harness-search grounding: nextSecondBrainOpportunitiesTask() (task-sources.js) already
// hands the implement pass the full, real content of every candidate note directly in
// promptContext.candidates, so there is nothing to grep for and no plan-stage search
// round-trip. The plan pass is a light sanity pass only; the implement pass is a plain
// scoring call with a closed JSON-array output contract (no diff, no prose).
function secondBrainOpportunitiesPlanPrompt(task) {
  const ctx = task.promptContext || {};
  const candidates = ctx.candidates || [];
  return [
    'A batch of Second Brain notes (under Research/ or Ideas/) have never been promoted into a project or a queued task. Your job in the next step is to SCORE each one and suggest ONE concrete next step -- no code change, no diff, this is pure judgment over text.',
    '',
    `Notes in this batch: ${candidates.map((c) => c.relPath).join(', ') || '(none)'}`,
    '',
    'Write a short plan (2-4 sentences): for each note, say what it looks like it is about at a glance and which kind of next step (draft a spec, needs more research first, merge into an existing project, or drop) seems most likely -- you will confirm this against the full note content in the next step.',
  ].join('\n');
}

function secondBrainOpportunitiesImplementPrompt(task, planText) {
  const ctx = task.promptContext || {};
  const candidates = ctx.candidates || [];
  const notesBlock = candidates.map((c) => `--- ${c.relPath} ---\n${truncate(c.content, 4000)}`).join('\n\n');
  return [
    'Earlier plan:',
    planText,
    '',
    'Score each of the following Second Brain notes for whether it represents a real opportunity worth turning into work. For EACH note decide:',
    '- score: an integer 0 (not actionable / already stale) to 3 (clearly worth acting on now)',
    '- nextStep: exactly ONE of "draft a product_spec_outline", "needs web research first", "merge into <existing project>" (name the real project if you choose this), or "drop"',
    '- rationale: one sentence',
    '',
    notesBlock || '(no note content provided)',
    '',
    'Output ONLY a JSON array, one object per note, in this exact shape and nothing else -- no markdown fence, no prose before or after:',
    '[{"note": "<relPath, copied exactly from above>", "score": 0, "nextStep": "...", "rationale": "..."}]',
  ].join('\n');
}

// pipeline_forensics (2026-09-01) -- deep root-cause study of why a class of pipeline
// tasks keeps failing. Two-call harness shape like stalenessAudit*: the plan pass proposes
// greps to locate the implicated pipeline code, the harness runs them against this repo's
// OWN src/, and the implement pass writes a RANKED prose report (no diff -- advisoryProse).
// The forensic evidence bundle (forensic-bundle.js) is already in ctx.evidenceText, incl.
// a contrast set of tasks that SUCCEEDED.
function pipelineForensicsPlanPrompt(task) {
  const ctx = task.promptContext || {};
  return [
    'A deterministic scan assembled the forensic evidence below about a class of pipeline tasks that keep FAILING. Your eventual job is to rank the root causes and recommend ONE pipeline fix -- but first, locate the real code.',
    '',
    `Subject: ${ctx.subjectKind || '?'} "${ctx.subjectKey || '?'}"  (signature: ${ctx.signature || '?'})`,
    '',
    ctx.evidenceText || '(no evidence text)',
    '',
    'Propose 1 to 3 SHORT search terms (a function name, a file name, a config key, or a few-word phrase) that would let you read the CURRENT code of the pipeline paths implicated above -- use the TIER -> SOURCE FILE map in the evidence to pick real targets (e.g. the tier where the failing tasks died, the tool the winners used that the losers did not).',
    '',
    'Output EXACTLY this format, one query per line, nothing else:',
    'QUERY: <search terms>',
    'QUERY: <search terms>',
  ].join('\n');
}

// 2026-09-06 ("Task Atomization" brain-dump: "debrief doesn't look at blocked tasks... can
// we use its concepts to improve the existing blocked task analysis" -- pipeline_forensics
// IS the existing blocked-task-side analysis, already doing a contrast-vs-successes study
// the same way debrief does one in reverse, but two disciplines debrief was hardened with
// afterward had never been ported back): (1) the closed-list AVAILABLE FILES constraint --
// pipelineDebriefImplementPrompt only got this after 2 real reports fabricated file paths
// despite real harness hits; the "Files:" line here had the exact same soft "cite real
// files" instruction and the exact same shape of risk, just never caught live yet. (2) an
// explicit honesty requirement mirroring debrief's own ALREADY-DETERMINISTIC CHECK section --
// "CONTRAST WITH SUCCESSFUL SIBLINGS" asked for a divergence paragraph unconditionally,
// with no permission to say the winner evidence doesn't actually support one.
function pipelineForensicsImplementPrompt(task, planText) {
  const ctx = task.promptContext || {};
  const hits = ctx.harnessHits || [];
  const files = ctx.harnessFiles || [];
  const hitsText = hits.length > 0
    ? hits.map((h) => `- ${h.file}:${h.line} (query "${h.query}"): ${h.text}`).join('\n')
    : '(no matches -- the searches found nothing new in this repo; work from the draftAttempts evidence)';
  const filesText = files.length > 0 ? formatFileContents(files) : '(no file content fetched)';
  const availablePaths = files.map((f) => f.path).filter(Boolean);
  const availablePathsText = availablePaths.length ? availablePaths.map((p) => `- ${p}`).join('\n') : '(none fetched)';

  const stable = [
    'You are running a pipeline FORENSIC STUDY: figuring out why a class of agent-manager tasks keeps failing, so the PIPELINE can be fixed. This is analysis, not a code change -- output prose, never a diff.',
    '',
    'METHOD -- follow it exactly:',
    '1. Rank the candidate ROOT CAUSES by COUNTERFACTUAL impact. For each cause, state plainly: "if this cause alone were fixed, the failing case WOULD / WOULD NOT have gone through, because <reason grounded in the evidence>."',
    '2. CONTRAST the failing tasks with the WINNER tasks named in the evidence (same task source / same decomposition parent, but they succeeded). What did the winners do -- which tier reached, which tool called, at which turn -- that the failing tasks did not? The divergence point is usually the root cause. If the evidence does not actually show what the winners did differently (too little winner evidence, or the winners look the same as the losers up to the failure point), say so plainly instead of asserting a divergence you cannot support -- a confident-sounding contrast the evidence does not back is worse than admitting the comparison is inconclusive.',
    '3. Cite REAL files: every file you name must be a real src/... path from the harness matches below or the "TIER -> SOURCE FILE" map in the evidence. Never invent a module or symbol name. The "Files:" line below must be copied verbatim from AVAILABLE FILES (or list none) -- never a path you searched for but never actually saw content for.',
    '4. The deliverable is a fix to THIS PIPELINE\'s code. NOT a re-attempt of the failed task. NOT a hand-built version of the feature the failed task was trying to build.',
    '',
    'End your report with EXACTLY these sections (prose, no JSON, no code fence), or the single line "NO CLEAR ROOT CAUSE" if the evidence genuinely does not support one:',
    '',
    'ROOT CAUSE RANKING',
    '1. <cause> -- Counterfactual: if fixed alone, WOULD / WOULD NOT have shipped, because <...>. Evidence: <src/file:line, draftAttempt tier X response, worklog call N>. Confidence: high|med|low.',
    '2. <cause> -- ...',
    '',
    'CONTRAST WITH SUCCESSFUL SIBLINGS',
    '<one short paragraph: what the winners did that the losers did not, and where their paths diverge -- or, if the evidence does not support a confident divergence, say so plainly and name the one thing that would be needed to confirm it, rather than asserting a pattern the evidence does not back>',
    '',
    'RECOMMENDED FOLLOW-UP FIX',
    'Strength: Strong | Worth exploring',
    'Files: src/<file>, ... (verbatim from AVAILABLE FILES below, or "none")',
    'Problem: <the ranked analysis, condensed to 2-4 sentences>',
    'Solution: <one concrete, safely-scoped change to the named files + a specific acceptance check that would prove it worked>',
    'Benefits: <what class of task stops failing>',
    '',
    'If instead the evidence does not support a confident root cause, output ONLY:',
    'NO CLEAR ROOT CAUSE -- <the one additional signal that would be needed>',
  ];
  const volatile = [
    'Earlier you proposed search terms to locate the implicated pipeline code:',
    '',
    planText,
    '',
    'FORENSIC EVIDENCE:',
    ctx.evidenceText || '(none)',
    '',
    `Failing tasks: ${(ctx.loserIds || []).join(', ') || '(see evidence)'}`,
    `Successful sibling tasks to contrast against: ${(ctx.winnerIds || []).join(', ') || '(see evidence)'}`,
    '',
    'The harness ran your searches against THIS repo\'s CURRENT src/. Real matches:',
    '',
    hitsText,
    '',
    'Full content of the matched file(s):',
    '',
    filesText,
    '',
    'AVAILABLE FILES -- the ONLY real file paths you may cite in the "Files:" line (copy verbatim; if empty, cite none):',
    '',
    availablePathsText,
  ];
  return assemblePrompt(stable, volatile);
}

// doc_drift_fix (2026-09-06, "Project Documentation" concept -- see drift-fix.js's own
// header for the full incident: drift-scan.js already correctly detected README.md's
// task-source table silently missing 6 real registered sources, every watchdog tick, but
// nothing ever turned that into a fix). The evidence already hands over every fact
// needed deterministically -- the real priority numbers, the real current table rows to
// insert after, any stale row's exact text to remove -- so the drafting model's only
// real job is writing an accurate one-line description per missing source, grounded in
// the harness-fetched code for it, and emitting the groupBJsonInstructions edit(s).
function driftFixPlanPrompt(task) {
  const ctx = task.promptContext || {};
  const missing = ctx.missingFromStatic || [];
  const stale = ctx.staleInStatic || [];
  return [
    `A deterministic drift check (drift-scan.js) found ${ctx.staticFile || 'a doc'} out of sync with the live registry: ${ctx.label || '(unlabeled check)'}.`,
    '',
    missing.length ? `Missing from ${ctx.staticFile}: ${missing.join(', ')}` : null,
    stale.length ? `Stale in ${ctx.staticFile} (no longer registered -- already located for you verbatim, no need to search for these): ${stale.join(', ')}` : null,
    '',
    `Propose one short search query PER missing name above (${missing.length || 0} total) to find its real registration code, so you can later write an accurate one-line description of what it actually does. Skip stale names entirely -- nothing to look up for those.`,
    '',
    'Output EXACTLY this format, one query per line, nothing else:',
    'QUERY: <search terms>',
  ].filter((l) => l !== null).join('\n');
}

function driftFixImplementPrompt(task, planText) {
  const ctx = task.promptContext || {};
  const hits = ctx.harnessHits || [];
  const files = ctx.harnessFiles || [];
  const hitsText = hits.length > 0
    ? hits.map((h) => `- ${h.file}:${h.line} (query "${h.query}"): ${h.text}`).join('\n')
    : '(no matches -- work from the current table rows and priorities alone)';
  const filesText = files.length > 0 ? formatFileContents(files) : '(no file content fetched)';
  const priorities = ctx.priorities || {};
  const priorityLines = Object.keys(priorities).length
    ? Object.entries(priorities).map(([name, p]) => `- ${name}: priority ${p} (exact, real, given -- never guess or change this number)`).join('\n')
    : '(none given -- every missing name must still get the priority shown in the plan-stage evidence above, if any)';
  const staleRowsText = (ctx.staleRows || []).length
    ? (ctx.staleRows || []).join('\n')
    : '(no stale rows to remove)';

  const stable = [
    'You are fixing a DOCUMENTATION DRIFT: a deterministic scan found a static doc list out of sync with the live task-source registry. This is a small, mechanical doc edit -- not a code change, and not a judgment call about which sources matter; that judgment was already made by the live registry itself.',
    '',
    `For each name in "missing from ${ctx.staticFile}", add exactly ONE new table row in EXACTLY the same format as the existing rows shown in CURRENT TABLE below: a pipe-delimited row of backtick-quoted name, priority number, one-line description. Use the REAL priority number given in REAL PRIORITIES below for that name -- never guess it, never reuse a different row's number. Write the description from the REAL fetched code shown below, in the same terse style as the existing rows (what file/queue dir it reads, what it writes) -- do not invent behavior the fetched code does not show; if no real code was fetched for a name, write a minimal, honest description from the CURRENT TABLE's own row format alone rather than guessing specifics.`,
    '',
    'For each STALE row listed below, remove it verbatim -- it is already located for you character-for-character; do not search for it or paraphrase it.',
    '',
    'Insert new rows immediately after the exact CURRENT TABLE text below (that text is your `find`; your `replace` is that same text plus your new row(s) appended after it, each on its own line).',
    '',
    groupBJsonInstructions,
  ];
  const volatile = [
    'REAL PRIORITIES (do not guess these):',
    priorityLines,
    '',
    'CURRENT TABLE (last real rows -- this exact text is your insertion anchor):',
    ctx.insertAfter || '(none)',
    '',
    'STALE ROWS TO REMOVE (verbatim, already located for you):',
    staleRowsText,
    '',
    'Earlier you proposed search terms to locate each missing source\'s real registration:',
    '',
    planText,
    '',
    'Real matches:',
    '',
    hitsText,
    '',
    'Full content of the matched file(s):',
    '',
    filesText,
  ];
  return assemblePrompt(stable, volatile);
}

// pipeline_debrief (2026-09-06, "The Debrief" concept -- Grimmethy: "A whole phase where we
// go through actually completed work to analyze for patterns that can make it more
// efficient in the future... what happened (the What), why it happened (the So What) and
// what should happen in the future (the Now What)."). Same two-call harness shape as
// pipelineForensics* right above: the plan pass proposes greps to locate the pipeline code
// implicated by the window's own evidence (a Now-What that names real code needs to see the
// CURRENT code, not remembered names), the harness runs them against this repo's own src/,
// and the implement pass writes the report. debrief-bundle.js's evidence (a bounded window
// of queue/done/ tasks that SHIPPED with their per-stage model-call profile, plus a contrast set of still-stuck
// siblings) is already in ctx.evidenceText.
// capability_debrief (2026-10-17, design note section 5a): same two-call harness shape as pipelineDebrief* -- the plan pass proposes greps that locate the
// CURRENT pipeline code for the failing source (its prompt builder, its definition, where its context is assembled), the harness runs them, and the
// implement pass writes the report from the bundle plus that code. capability-debrief-bundle.js's evidence is already in ctx.evidenceText.
function capabilityDebriefPlanPrompt(task) {
  const ctx = task.promptContext || {};
  return [
    'A deterministic scan found a task source that keeps FAILING on a small-tier model lane while a larger lane finishes the same work. The evidence bundle is below. Your eventual job is a CAUSE / EVIDENCE / NOW WHAT report: why the task does not fit the small model, and how to break it into smaller scoped work.',
    '',
    ctx.evidenceText || '(no evidence text)',
    '',
    `Propose 1 to 3 SHORT search terms (a function name, a file name, a config key, or a few-word phrase) that would let you read the CURRENT code that builds the prompt and context for the source "${ctx.clusterSource || 'the failing source'}" (its prompt builder, its source registration, where its input is assembled or windowed). Prefer names that appear in the evidence over guesses.`,
    '',
    'Output EXACTLY this format, one query per line, nothing else:',
    'QUERY: <search terms>',
    'QUERY: <search terms>',
  ].join('\n');
}

function capabilityDebriefImplementPrompt(task, planText) {
  const ctx = task.promptContext || {};
  const hits = ctx.harnessHits || [];
  const files = ctx.harnessFiles || [];
  const hitsText = hits.length > 0
    ? hits.map((h) => `- ${h.file}:${h.line} (query "${h.query}"): ${h.text}`).join('\n')
    : '(no matches -- work from the evidence alone)';
  const filesText = files.length > 0 ? formatFileContents(files) : '(no file content fetched)';
  const availablePaths = files.map((f) => f.path).filter(Boolean);
  const availablePathsText = availablePaths.length
    ? availablePaths.map((p) => `- ${p}`).join('\n')
    : '(none -- no real file content was fetched; a NOW WHAT item must not include a Files: line)';
  const stable = [
    'You are debriefing a FAILING task class: a source that keeps timing out, degenerating or erroring on a SMALL model lane while a larger lane finishes the same tasks. Goal: find the smallest change to THIS PIPELINE that lets the work fit the small model. The deliverable is a change to the pipeline (prompts, source definitions, splitting, trimming), never a re-attempt of the failed task.',
    '',
    'METHOD:',
    '1. CAUSE: name exactly ONE of: (a) PROMPT/CONTEXT TOO LARGE for the lane (compare prompt size and numCtx in the evidence), (b) SEVERAL JOBS IN ONE CALL, (c) MECHANICALLY DECIDABLE CALL (a deterministic check or transform could do it), (d) NEEDS REASONING DEPTH THE TIER LACKS. Say why that class and not the others, using the paired larger-lane result and the small-lane successes as contrast.',
    '2. EVIDENCE: cite specific task ids, attempts, wall times, numCtx, prompt sizes and scorecard numbers FROM THE BUNDLE. Do not invent any number, file, function or task id. If the bundle warns the lane was degraded, say the failures may be a hardware/server fault and propose nothing about the task.',
    '3. NOW WHAT: at most 2-3 concrete, BOUNDED proposals. Each names the exact stage or prompt to split, trim or make deterministic, the mechanism, and how the capability scorecard would show it worked (for example "the small-lane pass rate for this source rises above 85%"). Cite a Files: path only if copied verbatim from AVAILABLE FILES.',
    '',
    'End your report with EXACTLY these sections (prose, no JSON, no code fence):',
    '',
    'CAUSE',
    '<one class and why>',
    '',
    'EVIDENCE',
    '<cited facts from the bundle>',
    '',
    'NOW WHAT',
    '1. <title: the change> -- <mechanism, stage/prompt affected, how the scorecard shows it worked>. Files: <copied verbatim from AVAILABLE FILES, or omit>',
    '2. <...>',
    '',
    'If instead the work genuinely cannot be shrunk for this tier (class d, or the evidence cannot support a smaller scoped change), output ONLY:',
    'NOT SHRINKABLE AT THIS TIER -- <the reason, grounded in the evidence>',
  ];
  const volatile = [
    'Earlier you proposed search terms to locate the implicated pipeline code:',
    '',
    planText,
    '',
    'CAPABILITY EVIDENCE:',
    ctx.evidenceText || '(none)',
    '',
    `Failed small-lane tasks: ${(ctx.taskIds || []).join(', ') || '(see evidence)'}`,
    `Small-lane successes (contrast): ${(ctx.contrastIds || []).join(', ') || '(none)'}`,
    '',
    'The harness ran your searches against THIS repo\'s CURRENT src/. Real matches:',
    '',
    hitsText,
    '',
    'Full content of the matched file(s):',
    '',
    filesText,
    '',
    'AVAILABLE FILES -- the ONLY real file paths you may cite in a NOW WHAT Files: line (copy verbatim; if empty, cite none):',
    '',
    availablePathsText,
  ];
  return assemblePrompt(stable, volatile);
}

function pipelineDebriefPlanPrompt(task) {
  const ctx = task.promptContext || {};
  return [
    'A deterministic scan assembled the DETERMINISM-AUDIT evidence below: a window of pipeline tasks that SHIPPED, with their per-stage model-call profile, plus a contrast set of still-stuck siblings. Your eventual job is a WHAT / SO WHAT / NOW WHAT audit of where those model calls were spent on mechanically-decidable work -- but first, locate the real pipeline code any NOW WHAT recommendation would need to name.',
    '',
    ctx.evidenceText || '(no evidence text)',
    '',
    'Propose 1 to 3 SHORT search terms (a function name, a file name, a config key, or a few-word phrase) that would let you read the CURRENT code for: (a) the prompt-builder or dispatch for a stage the window\'s tasks spent model calls on (e.g. the plan / critique / review path for the dominant source), AND (b) any EXISTING deterministic gate, validator, or normalizer near that stage -- so the audit can tell whether a cheaper path is already there. Use the TIER -> SOURCE FILE map in the evidence to pick real targets.',
    '',
    'Output EXACTLY this format, one query per line, nothing else:',
    'QUERY: <search terms>',
    'QUERY: <search terms>',
  ].join('\n');
}

function pipelineDebriefImplementPrompt(task, planText) {
  const ctx = task.promptContext || {};
  const hits = ctx.harnessHits || [];
  const files = ctx.harnessFiles || [];
  const hitsText = hits.length > 0
    ? hits.map((h) => `- ${h.file}:${h.line} (query "${h.query}"): ${h.text}`).join('\n')
    : '(no matches -- the searches found nothing new in this repo; work from the evidence alone)';
  const filesText = files.length > 0 ? formatFileContents(files) : '(no file content fetched)';
  // Closed-list file citation (2026-09-06, real incident: 2 real debrief reports blocked
  // 3 attempts running, each time inventing a plausible-but-nonexistent path in NOW WHAT
  // -- `src/project-search.js`, `src/observability-review.js` -- EVEN on the one attempt
  // that had real harness hits and fetched file content in front of it. The open "cite a
  // real file" instruction was not enough to override the model's own training-data
  // guess at a plausible name. Grimmethy: "Debrief isn't meant to go digging around the
  // system for files" -- so instead of asking it to find/verify a path itself, hand it
  // the exact closed set of paths this task's OWN harness step already fetched real
  // content for, and require it copy one verbatim or cite none at all.
  const availablePaths = files.map((f) => f.path).filter(Boolean);
  const availablePathsText = availablePaths.length
    ? availablePaths.map((p) => `- ${p}`).join('\n')
    : '(none -- no real file content was fetched for this window; NOW WHAT must not include a Files: line for any item)';

  const stable = [
    'You are running a pipeline DETERMINISM AUDIT: a structured pass over work that already SHIPPED, to find model calls that were spent DECIDING something a deterministic check, transform, lookup, or an EXISTING gate could have decided. This is analysis, not a code change -- output prose, never a diff.',
    '',
    'METHOD -- WHAT / SO WHAT / NOW WHAT, exactly as named:',
    '1. WHAT: per shipped task (or cluster of near-identical ones): its source, and its model-call profile from the evidence -- which stages ran (plan / implement / critique / review-vote), how many calls each, cheap-local vs. slow-27B, how many attempts. Facts from the model_calls rows + history ONLY.',
    '2. SO WHAT: the audit. For every stage that spent model calls, ask: was that decision mechanically determinable from inputs the task ALREADY had? Flag a call that (a) re-derived work the task already specified (e.g. a plan pass for a task whose acceptanceCriteria already spell out the change), (b) reformatted output the model got wrong the SAME way across retries (a systematic bias a one-time transform fixes), (c) reviewed/critiqued a change whose correctness is a `node --check` + test run or an acceptance-criteria checklist, or (d) classified/routed by a signal already extractable (a path, an identifier, a registered label). Cite task id + history stage + model_calls row for each flag. If none of the window\'s stages show this, say so plainly.',
    '3. ALREADY-DETERMINISTIC CHECK: before recommending any deterministic replacement, check AVAILABLE FILES -- does a gate / normalizer / check for it already exist? If it does and is just not wired into this path, name WHERE it should be wired. If the window predates it, say the finding is STALE. NEVER re-propose code already present in the current src/.',
    '4. NOW WHAT: at most 2-3 concrete, BOUNDED changes. Each must name (a) the stage to make deterministic or skip, (b) the exact mechanism (a grep/substring check, an AST/`node --check` gate, a lookup table, a normalizer, running the acceptance criteria, or dropping the stage), and (c) roughly how many model calls per task it saves. If an item names a file, its Files: line MUST be copied EXACTLY (character-for-character) from the AVAILABLE FILES list below -- the ONLY closed set of files you may cite. Never invent, guess, paraphrase, or reconstruct a path. If AVAILABLE FILES is empty or none fit, omit the Files: line and recommend in prose. A recommendation naming no file is far better than one naming a wrong one.',
    '',
    'End your report with EXACTLY these sections (prose, no JSON, no code fence), or the single line "NO CONFIDENT INEFFICIENCY" if the evidence genuinely shows none:',
    '',
    'WHAT',
    '<per-task/cluster source + model-call profile, grounded in the evidence>',
    '',
    'SO WHAT',
    '<flagged model calls: stage, count, why the decision was mechanically decidable, cited evidence per flag>',
    '',
    'ALREADY-DETERMINISTIC CHECK',
    '<for each proposed replacement: does it already exist in AVAILABLE FILES? -- not-wired-into-this-path (say where) / stale (window predates it) / genuinely absent>',
    '',
    'NOW WHAT',
    '1. <stage to make deterministic or skip + exact mechanism + ~model-calls-saved per task> -- Files: <copied verbatim from AVAILABLE FILES, or omit this entirely>. Why: <one sentence tying it back to SO WHAT>.',
    '2. <...>',
    '',
    'If instead the evidence shows no real inefficiency, output ONLY:',
    'NO CONFIDENT INEFFICIENCY -- <the one additional signal that would be needed>',
  ];
  const volatile = [
    'Earlier you proposed search terms to locate the implicated pipeline code:',
    '',
    planText,
    '',
    'DEBRIEF EVIDENCE:',
    ctx.evidenceText || '(none)',
    '',
    `Completed (window) tasks: ${(ctx.taskIds || []).join(', ') || '(see evidence)'}`,
    `Contrast (still-stuck, same source) tasks: ${(ctx.contrastIds || []).join(', ') || '(none)'}`,
    '',
    'The harness ran your searches against THIS repo\'s CURRENT src/. Real matches:',
    '',
    hitsText,
    '',
    'Full content of the matched file(s):',
    '',
    filesText,
    '',
    'AVAILABLE FILES -- the ONLY real file paths you may cite in a NOW WHAT Files: line (copy verbatim; if empty, cite none):',
    '',
    availablePathsText,
  ];
  return assemblePrompt(stable, volatile);
}

// adhoc harness-search tier (2026-08-22, Grimmethy: "expand the tooling capabilities so
// that the local reasoning model can handle the work... I'd like to see the automated
// work being handled entirely locally"): a FIRST, cheap attempt at an adhoc-domain task
// using the same proven harness-grounded pattern pipeline_self_audit/arch_import already
// use, tried before the existing real Claude agentic path (adhoc-agentic-draft.js). NOT
// registered via updateTaskSource('adhoc', ...) -- that registration is already taken by
// adhocPlanPrompt/adhocImplementPrompt just below (a different, ungrounded generic dispatch
// target with no live callers), and this tier is invoked directly by
// adhoc-harness-draft.js, not through buildPlanPrompt/buildImplementPrompt's registry
// dispatch. Output is groupBJsonInstructions (same as adhocImplementPrompt) because
// adhoc-harness-draft.js turns that into a real diff via group-b-worktree-diff.js, the
// exact same contract adhoc-agentic-draft.js's own Claude call already produces
// (task.rawDiff via applyAdhocDiff) -- this tier is a drop-in ALTERNATIVE producer of that
// same shape, not a new apply path.
function adhocHarnessSearchPlanPrompt(task) {
  const ctx = task.promptContext || {};
  const rawText = requestText(ctx);
  // 2026-09-06, root-caused live: a file-decompose "move these symbols" sub-task names its
  // exact symbols in backticks, yet the harness-search tier picked the SOURCE file's own
  // path as its query instead -- a path mentioned in dozens of unrelated tests/docs/scripts
  // returns almost pure noise, one irrelevant file got embedded as "the" fetched content,
  // and the resulting bloated, low-signal context contributed to the plan pass truncating
  // on every retry. Surfacing the task's own named symbols explicitly, when present, steers
  // the model toward the highest-signal query it already has rather than guessing a path.
  const namedSymbols = backtickIdentifiers(rawText);
  return [
    'A human or an orchestrating agent submitted this one-off task directly.',
    '',
    `Title: ${task.title || ''}`,
    '',
    rawText,
    '',
    namedSymbols.length
      ? `This task names these specific symbol(s) by name (backtick-quoted above): ${namedSymbols.join(', ')}. Prefer these as your search terms -- a distinctive symbol name finds its real definition directly, where a bare file path (especially one also mentioned in unrelated tests, docs, or other tasks) mostly returns noise.`
      : null,
    namedSymbols.length ? '' : null,
    'Before anything else, propose 1 to 3 SHORT search terms (function/variable/file names, or a few-word phrase) likely to find the exact code this task is about -- think about which file(s) the task\'s own wording points at. The harness searches this repo AND any loaded plugin repo (e.g. agent-manager-hygiene), so a task about the pipeline\'s own behavior may point at code that lives in either.',
    '',
    'Output EXACTLY this format, one query per line, nothing else:',
    'QUERY: <search terms>',
    'QUERY: <search terms>',
  ].filter((l) => l !== null).join('\n');
}

function adhocHarnessSearchImplementPrompt(task, planText) {
  const ctx = task.promptContext || {};
  const hits = ctx.harnessHits || [];
  const files = ctx.harnessFiles || [];
  const hitsText = hits.length > 0
    ? hits.map((h) => `- ${h.root ? `[${path.basename(h.root)}] ` : ''}${h.file}:${h.line} (query "${h.query}"): ${h.text}`).join('\n')
    : '(no matches -- the searches found nothing in this repo or any loaded plugin repo)';
  const filesText = files.length > 0
    ? formatFileContents(files)
    : '(no file content fetched)';
  return [
    'Earlier you proposed search terms to find the code this task is about:',
    '',
    planText,
    '',
    `Title: ${task.title || ''}`,
    '',
    requestText(ctx),
    '',
    anchorFilesPromptBlock(task),
    'The harness ran those searches against this repo\'s real, current content, AND any loaded plugin repo\'s (e.g. agent-manager-hygiene) -- a hit tagged `[repo-name]` is from that OTHER repo, not this one; see the note on any such file below before proposing a diff. Real matches:',
    '',
    hitsText,
    '',
    'Full content of the matched file(s):',
    '',
    filesText,
    '',
    'If the real matches above clearly show you everything you need to make a small, safely-scoped fix, write it -- grounded ONLY in the real file content shown above, never a guessed or invented file/line/symbol. Stay inside exactly what the task asked for.',
    '',
    'If the searches did NOT find enough to confidently ground a real change -- e.g. this genuinely needs reading multiple files and reasoning across them, not just a keyword match, or it is not a code change at all -- output the empty string and nothing else. This is a legitimate outcome, not a failure: a deeper investigation pass will take over next.',
    '',
    groupBJsonInstructions,
  ].join('\n');
}

// product_spec GREENFIELD path (2026-08-20, see task-sources.js's nextProductSpecTask
// header for the full motivation): the request text and the current spec doc ARE the
// grounding, both handed over directly -- there is no code to read because the project
// doesn't exist yet, the spec INVENTS its entities. (The BROWNFIELD path -- an existing
// codebase -- skips these two prompts entirely; it goes through the local decompose ->
// fulfill lane, productSpecOutline*Prompt / productSpecSection*Prompt below.) The one
// thing this prompt insists on that a plain "write me
// a doc" prompt wouldn't: flag a real conflict with an EXISTING decision explicitly
// rather than silently overwriting it. A spec is the one artifact every later feature
// task gets grounded against -- a silently-resolved contradiction here is far more
// expensive than the same mistake in one throwaway code diff, since it propagates into
// everything built on top of it before anyone notices.
function productSpecImplementPrompt(task, planText) {
  const ctx = task.promptContext;
  return [
    'Earlier you wrote this PLAN for updating the product spec:',
    '',
    planText,
    '',
    ctx.specExists
      ? 'CURRENT SPEC (full current content -- any "find" text in your JSON output below must be an exact substring of this):'
      : 'CURRENT SPEC: (none yet -- write the FIRST version of the document.)',
    '',
    ctx.specExists ? `\`\`\`\n${ctx.currentSpec}\n\`\`\`` : '(empty)',
    '',
    `The request being incorporated: ${ctx.requestText}`,
    '',
    `The spec doc's path (use exactly this for "file" below): ${ctx.specRelPath}`,
    '',
    ctx.specExists
      ? 'Now write ONLY the JSON change to the spec doc. Prefer "edit" mode with a small, precisely-anchored find/replace over rewriting the whole document -- an edit that only touches the section the request actually concerns is easier for a human to review and confirm than a full rewrite.'
      : 'Now write ONLY the JSON change to create the spec doc (mode "create"), with clear section headings a later request can find and edit against (e.g. "## Entities", "## API", "## Decisions").',
    '',
    groupBJsonInstructions,
  ].join('\n');
}

// product_spec BROWNFIELD path (2026-08-30 redesign): the target project already has a
// real codebase, so the request describes structure that already exists -- too big for one
// blind local pass. It runs on the LOCAL model in two stages, each grounded by
// harness-mediated grep (the plan pass proposes `QUERY:` terms, the harness greps the
// repo, the implement pass gets real file content). No subscription agent.
//
// Stage 1 (product_spec_outline): decompose the request into ordered `### AC-NNN` section
// candidates -- the SAME format backlog_decomposition uses, so the generic AC-NNN writer
// and consumer apply unchanged.
function productSpecOutlinePlanPrompt(task) {
  const ctx = task.promptContext || {};
  return [
    'You are scoping the SECTIONS of a product specification document for a project that ALREADY has a working codebase. The spec must describe how the system really works, grounded in the real code -- it does not invent anything.',
    '',
    'THE REQUEST (this is the whole scope -- cover only what it concerns, do not spec the entire app):',
    ctx.requestText || '',
    '',
    ctx.specExists
      ? 'A spec doc already exists; treat what is in it as settled unless this request changes it.'
      : 'No spec doc exists yet -- this request bootstraps it.',
    '',
    'First, propose 1 to 3 SHORT search terms (identifiers, file names, or a few-word phrase) that will find the code this request is about.',
    '',
    'Output the queries EXACTLY in this format, one per line, nothing else on those lines:',
    'QUERY: <search terms>',
    'QUERY: <search terms>',
    '',
    'Then, below the queries, write a numbered PLAN (no doc prose yet) of the sections the spec needs for this request, IN DOC ORDER: data model / entities first, then the operations and rules on that data, then anything built on those (APIs, CLI, UI, integrations). Each section must be ONE focused slice of the request -- small enough for a single later drafting pass -- and must correspond to real code. Do not pad the list with sections the request does not call for.',
  ].join('\n');
}

function productSpecOutlineImplementPrompt(task, planText) {
  const ctx = task.promptContext || {};
  const hits = ctx.harnessHits || [];
  const files = ctx.harnessFiles || [];
  const hitsText = hits.length > 0
    ? hits.map((h) => `- ${h.file}:${h.line} (query "${h.query}"): ${h.text}`).join('\n')
    : '(no matches -- the searches found nothing in this repo)';
  const filesText = files.length > 0 ? formatFileContents(files) : '(no file content fetched)';
  return [
    'Earlier you proposed search terms and an ordered section plan for this product-spec request:',
    '',
    planText,
    '',
    `THE REQUEST: ${ctx.requestText || ''}`,
    '',
    'The harness ran your searches against THIS repo\'s real, current content. Real matches:',
    '',
    hitsText,
    '',
    'Full content of the matched file(s):',
    '',
    filesText,
    '',
    'Now write ONE candidate per section from your plan, IN PLAN ORDER (whatever comes first is drafted first -- the order is the doc order and is not cosmetic). Ground every section in a real file shown above; name real paths, never a guessed or invented one. If the searches found nothing that lets you scope a real section, output the empty string and nothing else.',
    '',
    'Each candidate MUST use exactly this format (it is parsed downstream and must match):',
    '',
    '### AC-NNN · Section Title',
    'Strength: Strong',
    'Files: comma, separated, REAL paths from the matches above (leave blank only if this section genuinely names no existing file)',
    '',
    'Problem:',
    'Which part of the request this section documents, and why it belongs at this position in the doc (what it depends on).',
    '',
    'Solution:',
    'What the section\'s prose must state about how the system actually works -- specific and grounded in the real files above, enough that a later pass can write the section without re-reading everything.',
    '',
    'Benefits:',
    'What a reader or a downstream build task can rely on once this section exists.',
    '',
    '"Section Title" becomes a `## ` heading in the final doc: one short line of plain text, no "<", ">", or "-->". (Strength may instead be "Worth exploring" or "Speculative" if you are unsure a section is correctly scoped.) Number your candidates AC-001, AC-002, ...; the real numbering is assigned when they are written to the doc.',
  ].join('\n');
}

// Stage 2 (product_spec_section): a candidate-fulfillment consumer -- draft ONE section at
// a time and deliver it as a Group-B `edit` that fills that section's placeholder block in
// Docs/PRODUCT_SPEC.md. The `find` anchor is pendingBlock() verbatim, so the model only
// has to copy a 4-line block and supply prose -- never echo the whole document.
function productSpecSectionPlanPrompt(task) {
  const ctx = task.promptContext || {};
  const fetched = ctx.fetchedFiles || [];
  return [
    'You are drafting ONE section of a product specification document for a project with a working codebase. Everything the section states about how the system behaves must come from real code, not memory or guesswork.',
    '',
    'THE SECTION BRIEF (from the spec outline -- this is the whole scope of this task):',
    '',
    ctx.body || '',
    '',
    fetched.length > 0 ? 'Code the outline already attached for this section:' : 'The outline attached no code for this section.',
    fetched.length > 0 ? formatFileContents(fetched) : '',
    '',
    'Propose 1 to 3 more SHORT search terms for anything the brief points at that the code above does not already show.',
    '',
    'Output the queries EXACTLY in this format, one per line, nothing else on those lines:',
    'QUERY: <search terms>',
    'QUERY: <search terms>',
    '',
    'Then, below the queries, write a short numbered PLAN for the section\'s prose: the specific things it will state and the real file(s) each is grounded in. No prose yet.',
  ].join('\n');
}

function productSpecSectionImplementPrompt(task, planText) {
  const ctx = task.promptContext || {};
  const fetched = ctx.fetchedFiles || [];
  const hits = ctx.harnessHits || [];
  const files = ctx.harnessFiles || [];
  const hitsText = hits.length > 0
    ? hits.map((h) => `- ${h.file}:${h.line} (query "${h.query}"): ${h.text}`).join('\n')
    : '(no additional matches)';
  const grounding = [
    fetched.length > 0 ? formatFileContents(fetched) : '',
    files.length > 0 ? formatFileContents(files) : '',
  ].filter(Boolean).join('\n\n') || '(no file content available)';
  const find = pendingBlock(ctx.candidateId, ctx.title);
  const replaceShape = filledBlock(ctx.candidateId, ctx.title, '<your section prose here>');
  return [
    'Earlier you proposed search terms and a plan for this one spec section:',
    '',
    planText,
    '',
    'THE SECTION BRIEF:',
    '',
    ctx.body || '',
    '',
    'Additional harness matches for your follow-up searches:',
    '',
    hitsText,
    '',
    'Real file content available to ground this section:',
    '',
    grounding,
    '',
    'Write the section prose now. Every statement about how the system works MUST come from the code shown above, cited by its real relative path where it matters -- no preamble, no invented files or symbols. If the code shown genuinely does not let you write this section, output the empty string and nothing else.',
    '',
    `Deliver it as ONE Group-B "edit" against the spec doc "${ctx.specRelPath}". The "find" value must be EXACTLY this block (the section's current placeholder in the doc), copied character for character:`,
    '',
    find,
    '',
    'The "replace" value is that SAME block with your prose swapped in for the "_(pending)_" line -- keep both `<!-- section:... -->` marker lines and the `## ` heading line byte-for-byte unchanged:',
    '',
    replaceShape,
    '',
    groupBJsonInstructions,
  ].join('\n');
}

// backlog_decomposition (2026-08-20, see task-sources.js's nextBacklogDecompositionTask
// header): turns the confirmed spec into an ORDERED, dependency-aware sequence of real
// feature-implementation candidates -- same two-call shape as arch_discovery (plan
// identifies WHAT, implement writes the final AC-NNN candidate write-up(s)), reusing that
// exact candidate format so nextCandidateFulfillmentTask can consume the result with zero
// new code. The one thing this prompt insists on beyond arch_discovery's own instructions:
// ORDER matters here in a way it doesn't for arch_discovery's independent friction points --
// candidates must come out schema/data-model first, then core operations, then anything
// that depends on those, because the consumer drains them strictly top-to-bottom.
function projectSearchImplementPrompt(task, planText) {
  const ctx = task.promptContext;
  const resultsText = ctx.searchResults && ctx.searchResults.length > 0
    ? ctx.searchResults.map((r) => {
      if (r.error) return `(query "${r.query}", ${r.source}: search failed -- ${r.error})`;
      return `- [${r.source}] ${r.name} -- ${r.description || '(no description)'} (${r.stat || ''}) -- ${r.url} (found via query "${r.query}")`;
    }).join('\n')
    : '(no results -- the searches returned nothing usable)';
  return [
    `Earlier you proposed search queries for project "${ctx.projectTag}":`,
    '',
    planText,
    '',
    'The harness ran those queries against GitHub and Hugging Face. Real results:',
    '',
    resultsText,
    '',
    // 2026-09-16 incident: when live search was unavailable, the model fabricated findings
    // to satisfy an implicit "must return results" expectation. This clause makes NO_RESULTS
    // or an empty findings list a valid terminal output. Do NOT remove -- enforced by
    // src/test_project_search_zero_findings_prompt.js.
    'If the search tools were unavailable, or a query above shows only failure lines (ENOTFOUND, ' +
      'timeout, "search failed", or "(no results -- the searches returned nothing usable)"), do NOT ' +
      'narrate the failure, apologize, or refuse. Instead, output a structured zero-findings record: ' +
      'an empty findings array plus one note line stating that the searches could not be completed. ' +
      'That is a complete, approvable output -- not a refusal.',
    '',
    'Now write 0 to N findings from the REAL results above -- do not invent a project that is not ' +
      'listed. It is fine and expected to write nothing if none of the results are genuinely useful. ' +
      'For each finding you keep, rate it Strong or Weak: Strong means specifically, concretely useful ' +
      'to this project (say how); Weak means plausibly related but not clearly actionable.',
    '',
    'Every factual detail you state about a project -- star count, file names, what it does, what ' +
      'language/library it uses -- must come only from the description/stat text given above for that ' +
      'result, not from your own training-data knowledge of the name or URL, even if you recognize it. ' +
      'If the description above does not mention a detail (e.g. a specific file, an exact star count ' +
      'different from the one given), do not state that detail -- describe only what the result line ' +
      'above actually says. This has caused real rejections before (fabricated star counts, an invented ' +
      'missing file in a real repo) -- confirmed live 2026-08-19.',
    '',
    'Each finding MUST use exactly this format (must match this parser exactly or it cannot be consumed downstream):',
    '',
    '### PROJECT: name',
    'Source: github OR huggingface',
    'URL: the real url from the results above',
    'Description: one or two sentences',
    'Relevant to: ' + ctx.projectTag + ' -- specific reason',
    'Strength: Strong OR Weak',
    'Query: the query that found it (Strong findings only)',
    'Rationale: what specifically this could feed into (Strong findings only)',
  ].join('\n');
}

function troubleLogImplementPrompt(task, planText) {
  const ctx = task.promptContext;
  return [
    `Earlier you wrote this PLAN for ticket ${ctx.ticketId || task.id}:`,
    '',
    planText,
    '',
    groupBJsonInstructions,
  ].join('\n');
}

// General pipeline pattern, added 2026-08-03: some data an implement pass needs is not
// something to GENERATE at all -- it's already fully known (an exact field list, an API
// call shape copied verbatim from real code, a connection-string pattern). Live testing
// this session found the local model substitutes a plausible-looking but WRONG version of exactly
// this kind of data on every attempt (4 separate redrafts of the same field-list array,
// 4 different wrong lists, none matching the one given verbatim in the prompt) -- not
// random hallucination, but confidently reaching for a generic prior over the specific
// given data, even under an explicit "copy these exact strings" instruction. Distinct
// from the preDrafted escape hatch above (local-worker.ps1) which skips generation for an
// ENTIRE already-known implementResponse -- this is for the more common case where only
// PART of a file is fixed/known and the surrounding logic still needs real generation.
// task.promptContext.fixedLiterals: optional array of { name, content } -- content is
// required to appear character-for-character in the final draft. Paired with a
// deterministic post-implement grep gate in review-runner.ps1 that verifies compliance
// before spending a local-model review call, and gives a specific expected-vs-found diff back
// to the next redraft attempt instead of vague prose criticism.
function adhocImplementPrompt(task, planText) {
  return [
    'Earlier you wrote this PLAN for a one-off task submitted directly by a human or an orchestrating agent:',
    '',
    planText,
    '',
    ...skipPathDirective(task, 'implement'),
    ...fixedLiteralsBlock(task),
    POLL_IMPLEMENT_LINES,
    IO_IMPLEMENT_LINES,
    '',
    groupBJsonInstructions,
  ].join('\n');
}

// Distinct from groupBJsonInstructions above -- that shape is a file-change directive
// (create/edit/delete); this is a classification record, consumed by
// apply-group-a.js's applyBrainDumpSort (which appends rawText into secondBrainPath and
// marks the entry sorted), not applied to any repo file.
// ---- Generic fallback (used when no registry entry matches, or a matched entry has no
// buildPlanPrompt/buildImplementPrompt of its own) ----

function genericFallbackPlanPrompt(task) {
  throw new Error(`no prompt template for domain=${task.domain} source=${task.source}`);
}

function genericFallbackImplementPrompt(task, planText) {
  const blocks = [
    'Earlier you wrote this PLAN:',
    '',
    planText,
    '',
    'Now write ONLY the concrete next step described by step 1 of that plan -- keep it small ' +
      'and specific, not the whole plan at once.',
  ];
  
  // Always include the test requirement: every code change must include corresponding tests.
  // This is the shared cause of the "touches no test" class of needs-work branches -- the
  // prompt previously only added this rule after a prior rejection, so the first attempt never
  // got the instruction and agents routinely produced code-only changes that the automatic
  // check (review-verify.js) flags as needs-work.
  blocks.push('');
  blocks.push('RULE: Every code change must include corresponding test changes. When editing, creating, or deleting source files, you MUST also update or create tests to verify the change works correctly.');
  
  // Add a stronger reminder if there's a prior "touches no test" verdict or rejection
  const hasTouchesNoTestHistory = hasPriorTouchesNoTest(task);
  if (hasTouchesNoTestHistory) {
    blocks.push('');
    blocks.push('NOTE: Your previous attempt was rejected because it "touches no test". You MUST include tests with this revision.');
  }
  
  return blocks.join('\n');
}

function hasPriorTouchesNoTest(task) {
  // Check for prior verdict with "touches no test" reason
  if (task && task.promptContext && task.promptContext.priorVerdict) {
    const pv = task.promptContext.priorVerdict;
    if (pv.verdict === 'needs-work' && Array.isArray(pv.reasons)) {
      return pv.reasons.some(reason => 
        typeof reason === 'string' && reason.toLowerCase().includes('touches no test')
      );
    }
  }
  
  // Check for prior rejection feedback mentioning "touches no test"
  if (task && Array.isArray(task.priorRejectionFeedback)) {
    return task.priorRejectionFeedback.some(feedback =>
      typeof feedback === 'string' && feedback.toLowerCase().includes('touches no test')
    );
  }
  
  return false;
}

// ---- Wire this package's 6 built-in sources' prompt builders into the registry ----

updateTaskSource('trouble_log', { buildPlanPrompt: troubleLogPlanPrompt, buildImplementPrompt: troubleLogImplementPrompt });
// arch_review / arch_import_review / arch_discovery / arch_import / unused_export prompt
// wiring moved to the agent-manager-hygiene plugin (2026-08-27); their builder bodies stay
// exported from this file. backlog_fulfillment still reuses archReview* below.
// observability_fix/performance_fix -- moved to src/maintenance/observability-review.js
// and src/maintenance/performance-review.js (2026-08-23), each with its own small
// plan/implement prompt pair now instead of reaching for archReviewPlanPrompt here.
updateTaskSource('secondbrain', { buildPlanPrompt: secondbrainPlanPrompt });
updateTaskSource('brain_dump_sort', { buildPlanPrompt: brainDumpSortPlanPrompt, buildImplementPrompt: brainDumpSortImplementPrompt });
updateTaskSource('brain_dump_resolution_check', { buildPlanPrompt: resolutionCheckPlanPrompt, buildImplementPrompt: resolutionCheckImplementPrompt });
updateTaskSource('path_prefetch_resolve', { buildPlanPrompt: pathPrefetchResolvePlanPrompt, buildImplementPrompt: pathPrefetchResolveImplementPrompt });
// apply is NOT set here (unlike most of this file's other updateTaskSource calls) --
// 'adhoc' already got apply: applyAdhocDiff at its own registerTaskSource() call in
// task-sources.js, same file unused_export's own apply:applyVerdictOnly is attached in.
// apply-task.js requires task-sources.js directly but never requires this file at all,
// so a custom apply attached only here would be invisible to it -- confirmed live
// 2026-08-17 testing this exact feature (Brain Dump #67): drafting/review worked (both
// go through this file), but apply fell through to the generic Group B JSON-diff path
// and failed parsing a real unified diff as JSON, every time, until apply moved to
// task-sources.js instead. local-draft.js's draftTask() now bypasses
// buildPlanPrompt/buildImplementPrompt's generic implement pass for domain:'adhoc'
// entirely in favor of a real agentic implement (adhoc-agentic-draft.js) -- these two
// stay registered regardless, still a real, generic dispatch target (see this file's
// own CLI entry point at the bottom), just no longer reachable from the adhoc
// production path specifically.
updateTaskSource('adhoc', { buildPlanPrompt: adhocPlanPrompt, buildImplementPrompt: adhocImplementPrompt });
// No buildImplementPrompt -- domain==='research' bypasses buildImplementPrompt entirely
// (see local-draft.js's own domain==='research' branch), same as adhoc's agentic bypass
// just above. Only the mandatory plan stage needs a real template here.
updateTaskSource('research_task', { buildPlanPrompt: researchPlanPrompt });
// observability_review/performance_review -- moved to src/maintenance/ (2026-08-23),
// each with its own plan/implement prompt pair now instead of living here.
updateTaskSource('project_search', { buildPlanPrompt: projectSearchPlanPrompt, buildImplementPrompt: projectSearchImplementPrompt });
updateTaskSource('deep_dive', { buildPlanPrompt: deepDivePlanPrompt, buildImplementPrompt: deepDiveImplementPrompt });
updateTaskSource('pipeline_self_audit', { buildPlanPrompt: pipelineSelfAuditPlanPrompt, buildImplementPrompt: pipelineSelfAuditImplementPrompt });
updateTaskSource('pipeline_health_audit', { buildPlanPrompt: pipelineHealthAuditPlanPrompt, buildImplementPrompt: pipelineHealthAuditImplementPrompt });
updateTaskSource('ui_visibility_audit', { buildPlanPrompt: uiVisibilityAuditPlanPrompt, buildImplementPrompt: uiVisibilityAuditImplementPrompt });
updateTaskSource('staleness_audit', { buildPlanPrompt: stalenessAuditPlanPrompt, buildImplementPrompt: stalenessAuditImplementPrompt });
updateTaskSource('second_brain_opportunities', { buildPlanPrompt: secondBrainOpportunitiesPlanPrompt, buildImplementPrompt: secondBrainOpportunitiesImplementPrompt });
updateTaskSource('pipeline_forensics', { buildPlanPrompt: pipelineForensicsPlanPrompt, buildImplementPrompt: pipelineForensicsImplementPrompt });
updateTaskSource('capability_debrief', { buildPlanPrompt: capabilityDebriefPlanPrompt, buildImplementPrompt: capabilityDebriefImplementPrompt });
updateTaskSource('pipeline_debrief', { buildPlanPrompt: pipelineDebriefPlanPrompt, buildImplementPrompt: pipelineDebriefImplementPrompt });
updateTaskSource('doc_drift_fix', { buildPlanPrompt: driftFixPlanPrompt, buildImplementPrompt: driftFixImplementPrompt });
updateTaskSource('product_spec', { buildPlanPrompt: productSpecPlanPrompt, buildImplementPrompt: productSpecImplementPrompt });
updateTaskSource('product_spec_outline', { buildPlanPrompt: productSpecOutlinePlanPrompt, buildImplementPrompt: productSpecOutlineImplementPrompt });
updateTaskSource('product_spec_section', { buildPlanPrompt: productSpecSectionPlanPrompt, buildImplementPrompt: productSpecSectionImplementPrompt });
updateTaskSource('backlog_decomposition', { buildPlanPrompt: backlogDecompositionPlanPrompt, buildImplementPrompt: backlogDecompositionImplementPrompt });
// backlog_fulfillment reuses arch_review's own prompt builders verbatim -- turning one
// AC-NNN candidate (candidateId/title/files/body) into a real diff is the same job
// regardless of which candidates doc it came from; see task-sources.js's
// registerTaskSource('backlog_fulfillment', ...) header for the full reasoning.
updateTaskSource('backlog_fulfillment', { buildPlanPrompt: archReviewPlanPrompt, buildImplementPrompt: archReviewImplementPrompt });
updateTaskSource('pipeline_forensics_fix', { buildPlanPrompt: archReviewPlanPrompt, buildImplementPrompt: archReviewImplementPrompt });

// ---- Thin lookup functions -- the real public API of this file ----

// Added 2026-08-03: queue-watchdog.ps1 has carefully tracked WHY every past attempt on
// this task was rejected (task.priorRejectionFeedback, one string per attempt) since it
// first existed -- but until now nothing ever read it back out. Confirmed live this
// session: a task redrafted 3 times in a row made a DIFFERENT wrong thing each time
// (missing field list -> then a different content bug -> then a wrong Prisma property
// name) rather than fixing the specific thing it was just told about, because it never
// saw that feedback -- each redraft was a blind fresh roll, not an informed retry.
// Domain-agnostic (lives in the two thin lookup functions below, not per-source
// builders) so every task source benefits, not just adhoc.
function buildPlanPrompt(task) {
  const sourceName = resolveSourceName(task);
  const source = getRegisteredSource(sourceName);
  const prior = priorRejectionBlock(task) + priorVerdictBlock(task);
  const base = source && typeof source.buildPlanPrompt === 'function'
    ? source.buildPlanPrompt(task)
    : genericFallbackPlanPrompt(task);
  return rustGuideBlock() + (prior ? prior + base : base) + BEHAVIOURAL_CRITERIA_RULES;
}

// Behavioural-criteria rules, appended to every plan prompt by buildPlanPrompt below (shared,
// not per-source), so each criterion is a check on behaviour the test run or a command can prove.
const BEHAVIOURAL_CRITERIA_RULES = [
  '',
  'CRITERIA RULES (apply to every criterion you write):',
  '- Each criterion states what the code does once the change is made, and must be checked by running tests in this repo, or by a command whose output proves that behaviour. Take every criterion from a sentence of the request, not from a guess about how the code is named.',
  '- A criterion must not require a grep for an identifier name the request did not give you. Name a symbol in a check only when the request names it.',
  '- For a change that adds behaviour, a check reads the lines the change ADDS and runs them.',
  '- When the request asks to remove, rename or replace something, a "no match" grep for it over the whole files is the right check.',
  '- A grep or a file check is enough when the request changes only comments, docs or config; a behaviour change needs a test that runs.',
  '- Put any check that can only run after the branch merges on its own line starting AFTER MERGE:. Those lines are for the human reviewer and are not criteria.',
].join('\n');

// Rust guide for local models: loaded into the prompt only when the repo the pipeline
// builds for has a Cargo.toml at its root (isRustRepo). Static text, read per prompt build.
function rustGuideBlock() {
  let root;
  try { root = require('./config.js').getConfig().repoRoot; } catch { return ''; }
  if (!isRustRepo(root)) return '';
  try {
    return require('fs').readFileSync(path.join(__dirname, '..', 'docs', 'guides', 'rust.md'), 'utf8') + '\n\n';
  } catch { return ''; }
}

// Ground-truth section for the implement prompt: the real ALL_CAPS constant lines of each target file, so the model
// quotes actual names before it writes code. The wrapper header lives here; per-file lines come from groundingBlock so
// the module's own HEADER is not repeated. Empty (no change to the prompt) when the task names no target paths.
function implementGroundingSection(task) {
  const targets = Array.isArray(task.targetPaths) ? task.targetPaths : [];
  if (targets.length === 0) return '';
  const root = task.repoRoot || process.cwd();
  const sections = targets.map((p) => groundingBlock(p, root));
  return ['Ground truth from target file. Do not invent alternative names.', ...sections].join('\n\n') + '\n\n';
}

function buildImplementPrompt(task, planText, options) {
  const sourceName = resolveSourceName(task);
  const source = getRegisteredSource(sourceName);
  const prior = priorRejectionBlock(task) + priorVerdictBlock(task);
  const base = source && typeof source.buildImplementPrompt === 'function'
    ? source.buildImplementPrompt(task, planText)
    : genericFallbackImplementPrompt(task, planText);
  const strict = (options && options.strictCite) ? strictCiteConstraintBlock(task) : '';
  const grounding = implementGroundingSection(task);
  return prior + grounding + base + '\n\nDo not cite file:line references (e.g. src/foo.js:42) unless the file was confirmed in the pre-check; unconfirmed citations are stripped before review.' + strict;
}

// Independent second-opinion pass: a fresh model call reviews the drafter's own Implement
// output before it ever reaches the review queue. Catches issues earlier and cheaper than
// waiting for the review pass.
// 40000, not the old 3000: deep_dive/arch_discovery/arch_import already cap real file
// content at a 24000-char budget (DEEP_DIVE_CONTEXT_BUDGET_CHARS / ARCH_DISCOVERY_CONTEXT_
// BUDGET_CHARS in task-sources.js) before it ever reaches a prompt, and hand that FULL,
// untruncated content to plan/implement. This function re-serializes the whole
// promptContext (not just file content) and used to truncate it at 3000 -- 8x smaller than
// what the drafting stages already saw -- guaranteeing critique's own view was cut off
// mid-file for nearly any real community. Reproduced live 2026-07-21
// (deep-dive-autogen-microsoft-7/-20): critique saw a truncated source, concluded it
// "cannot verify" the plan's claims, flagged that as an issue, and the resulting revision
// pass produced hedging/refusal text citing that same truncation -- text review then
// correctly rejects for being unverifiable meta-commentary, but the actual defect was this
// prompt handing critique less context than the draft itself was written from. 40000 gives
// headroom above the 24000-char budget for JSON-escaping overhead and non-file metadata
// while still bounding domains (adhoc, etc.) with unbounded promptContext shapes.
function buildCritiquePrompt(task, planText, implementText) {
  return [
    'IMPORTANT: You did NOT write this draft. Treat every claim in it as unverified — do not defer to it just because it reads confidently.',
    '',
    `TASK: ${task.title}`,
    `DOMAIN/SOURCE: ${task.domain}/${task.source}`,
    '',
    truncate(JSON.stringify(task.promptContext), 40000),
    '',
    '=== PLAN ===',
    planText,
    '',
    '=== IMPLEMENT DRAFT (the one you are reviewing) ===',
    implementText,
    '',
    ...(Array.isArray(task.preFilterFlags) && task.preFilterFlags.length ? [
      'DETERMINISTIC PRE-CHECKS (run before you, on the plan and/or this draft) flagged the following -- treat each as a LEAD to verify against the inputs, not a verdict:',
      ...task.preFilterFlags.map((f) => `- ${f.type}: ${f.detail}`),
      'For a `missing-file` lead specifically: it is only a real problem if the draft CLAIMS that path already exists (edits/reads it as existing code). It is NOT a problem if the draft is CREATING that file, or the path lives in another repo the checker cannot see.',
      '',
    ] : []),
    'Output contract: if the draft has NO real problems against the given inputs, output exactly and ONLY the literal string `NO ISSUES FOUND`. If it DOES have problems, list each as a separate numbered point. Each point must state (a) what is wrong and (b) which specific fact/input/requirement it contradicts or fails to meet — vague stylistic nitpicks do not count.',
    '',
    'Do NOT invent a problem just to have something to say. If the draft genuinely looks fine against the given inputs, output must be `NO ISSUES FOUND` and nothing else.',
    '',
    'Do not cite file:line references (e.g. src/foo.js:42) unless the file was confirmed in the pre-check; unconfirmed citations are stripped before review.',
  ].join('\n');
}

// Targeted-correction pattern: fed back only when buildCritiquePrompt flagged real issues.
//
// 2026-10-14 (bd-1795877877060 prompt drift): small local models drift when the revision
// prompt includes the model's own prior output as the base -- the model re-paraphrases
// its own words, compounding errors each pass. Reconstruct from the stored original task
// (`task.prompt`) plus harness-written feedback (`task.priorRejectionFeedback`) and the
// critique's flagged problems. Drop the `planText`, `implementText`, `critiqueText`
// parameters; the function now reads `task.critiqueText` and `task.priorRejectionFeedback`
// directly. The model already has its own prior output in conversation history, so
// re-sending it adds drift risk with no informational gain.
function buildRevisionPrompt(task) {
  const critiqueText = task.critiqueText || '';
  const feedback = Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : [];
  const feedbackBlock = feedback.length > 0
    ? ['\n=== PRIOR REJECTION FEEDBACK (harness-written) ===', ...feedback.map((f, i) => `${i + 1}. ${f}`), '=== END FEEDBACK ===\n'].join('\n')
    : '';
  return [
    'Your earlier draft was independently reviewed by a second call. Specific problems were flagged in the CRITIQUE section below.',
    '',
    'Produce ONE corrected version that addresses every flagged problem. If you believe a specific flag is itself mistaken or inapplicable, leave that part of the draft unchanged — but add exactly one short line at the very end starting with `NOTE:` explaining briefly why that particular flag was not applied.',
    '',
    '=== ORIGINAL TASK ===',
    task.prompt,
    '',
    critiqueText ? `=== CRITIQUE (flagged problems) ===\n${critiqueText}\n=== END CRITIQUE ===\n` : '',
    feedbackBlock,
  ].join('\n') + targetGroundingSuffix(task);
}

// Optional: when a task names target paths, append their ground-truth constant lines so the
// model quotes real names. Empty (no change to the prompt) when no targets are set.
function targetGroundingSuffix(task) {
  const targets = Array.isArray(task.targetPaths) ? task.targetPaths : [];
  if (targets.length === 0) return '';
  return '\n\n' + groundingBlockForTask(task.repoRoot || process.cwd(), targets);
}

module.exports = {
  adhocPlanSizeBlock,
  consumerLabel, deepDivePlanPrompt,
  buildPlanPrompt, buildImplementPrompt, truncate, buildCritiquePrompt, buildRevisionPrompt, groupBJsonInstructions, candidateSplitInstructions, formatFileContents, priorRejectionBlock, priorVerdictBlock,
  adhocHarnessSearchPlanPrompt, adhocHarnessSearchImplementPrompt, skipPathDirective, seedPlanBlock, exactPrincipleLines, planGroundingBlock, hubStatusGroundingBlock, planCritiqueFeedbackBlock,
  pipelineForensicsPlanPrompt, pipelineForensicsImplementPrompt,
  secondBrainOpportunitiesPlanPrompt, secondBrainOpportunitiesImplementPrompt,
  pipelineDebriefPlanPrompt, pipelineDebriefImplementPrompt,
  capabilityDebriefPlanPrompt, capabilityDebriefImplementPrompt,
  driftFixPlanPrompt, driftFixImplementPrompt,
  // Exported for the out-of-tree hygiene plugin (agent-manager-hygiene), which owns the
  // arch_* / unused_export task sources and does their updateTaskSource() wiring itself.
  // Bodies stay here; archReview{Plan,Implement}Prompt also stay wired below for core
  // backlog_fulfillment.
  archReviewPlanPrompt, archReviewImplementPrompt,
  archDiscoveryPlanPrompt, archDiscoveryImplementPrompt,
  RETRY_HYGIENE_PREFIX, archImportPlanPrompt, archImportImplementPrompt,
  unusedExportPlanPrompt, unusedExportImplementPrompt,
  productSpecOutlinePlanPrompt, productSpecOutlineImplementPrompt,
  productSpecSectionPlanPrompt, productSpecSectionImplementPrompt,
  projectSearchPlanPrompt, projectSearchImplementPrompt,
  genericFallbackImplementPrompt,
};

if (require.main === module) {
  const fs = require('fs');
  // Loads the consumer's own registration file (project-specific sources like this
  // pipeline's state_targets/field_map_gap) -- without this, buildPlanPrompt/
  // buildImplementPrompt would throw "no prompt template" for any non-built-in source,
  // since this CLI process starts fresh per task with only the 6 built-ins registered.
  const { ensureRegistered } = require('./config.js');
  ensureRegistered();
  const [, , taskPath, pass, planTextPath, implementTextPath, critiqueTextPath] = process.argv;
  const task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));

  if (pass === 'plan') {
    process.stdout.write(buildPlanPrompt(task));
  } else if (pass === 'implement') {
    const planText = fs.readFileSync(planTextPath, 'utf8');
    // Optional strict-cite variant for manual testing: STRICT_CITE=1 appends the
    // "cite only verified-files" constraint block on top of the base prompt.
    const opts = process.env.STRICT_CITE === '1' ? { strictCite: true } : undefined;
    process.stdout.write(buildImplementPrompt(task, planText, opts));
  } else if (pass === 'critique') {
    const planText = fs.readFileSync(planTextPath, 'utf8');
    const implementText = fs.readFileSync(implementTextPath, 'utf8');
    process.stdout.write(buildCritiquePrompt(task, planText, implementText));
  } else if (pass === 'revise') {
    // buildRevisionPrompt now reads task.critiqueText and task.priorRejectionFeedback
    // directly; the CLI wires them in from the file arguments for ad-hoc testing.
    const critiqueText = fs.readFileSync(critiqueTextPath, 'utf8');
    task.critiqueText = critiqueText;
    process.stdout.write(buildRevisionPrompt(task));
  } else {
    console.error('usage: node prompts.js <task.json> [plan|implement|critique|revise] [<planText>|<implementText>|<critiqueText>]...');
    process.exit(1);
  }
}
