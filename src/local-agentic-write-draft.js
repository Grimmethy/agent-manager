'use strict';

const { GIT_OWNERSHIP_RULE } = require('./lib/git-ownership.js');
const { pythonTestCommandNote } = require('./review-verify.js');
const { repoHasPython } = require('./lib/draft-sandbox.js');
const { requestText } = require('./lib/request-text.js');
const { isRentedModel } = require('./rented-model-name.js');

// Adhoc draft tier 3, LOCAL (2026-09-01, Grimmethy: "Those reasoning workers are supposed
// to go through qwen. Claude needs to be removed as a dependency from that system."). The
// local-model replacement for the deleted Claude adhoc-agentic-draft.js: a real multi-turn
// investigate -> edit -> verify loop via local-tool-client.js's runPlanWithTools() with
// its WRITE tool set (write_file / edit_file / run_bash, bwrap-sandboxed), pointed at an
// ISOLATED git worktree so nothing touches the real apply-target tree -- only the
// resulting `git diff` survives, captured the same way the Claude tier did.
//
// This is now the primary adhoc implement path, not an experiment: default-ON, gated only
// by AGENT_MANAGER_LOCAL_AGENTIC_WRITE=false and the shared queue/.chat-write-tools-disabled
// kill switch. It runs AFTER the cheaper local tiers (adhoc-harness-draft.js tier 1,
// local-agentic-draft.js tier 2 read-only); if it also declines, the task blocks for a
// human -- there is no Claude fallback.
//
// Known limits vs. the old Claude tier (accepted trade-offs): runPlanWithTools's per-turn
// 240s ceiling (a run_bash command is ended only when stuck; the prompt still asks for TARGETED
// checks -- py_compile on changed files, one test module -- not a full suite), a smaller
// turn budget, and the local model being materially less reliable at agentic tool use
// (docs/pipeline-incident-2026-07-19.md). Mitigations: the isolated worktree (a bad edit
// can't corrupt the real tree), human-gated review still decides whether the diff applies,
// and dead-process-check.js's zombie-restart threshold bounds a stuck run.

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { getConfig } = require('./config.js');
const { runPlanWithTools, ORIENT_TURN_LIMIT, REQUEST_TIMEOUT_MS } = require('./local-tool-client.js');
const { isForgePause } = require('./gpu-guard.js');
const { resolveReadOnlySiblingRoots } = require('./accessible-roots.js');
const { recordCall: defaultRecordModelCall } = require('./model-stats-client.js');
const { recordIfThrows } = require('./partial-usage.js');
const { runAgenticDraftInWorktree, priorRejectionBlock, groundedOnlyBlock, formatSubTaskProposalsForReview, askBackAllowed, buildChoiceNote, readResolution } = require('./agentic-draft-common.js');
const { priorVerdictBlock } = require('./lib/prompt-blocks.js');
const { detectContradictoryLiteralAcceptance } = require('./acceptance-criteria.js');
const { detectStaleDecomposePremise } = require('./decompose-premise-check.js');
const { buildStalePremiseReport } = require('./stale-premise');
const { externalStateScope, isGitRemoteAction } = require('./external-state-scope.js');
const { runDecomposePassIfAvailable } = require('./decompose-pass-route.js');
const { deterministicPlanSplit, repairEnabled } = require('./plan-step-split.js');
const { oversizedFiles } = require('./file-length-flags-reader.js');
const { anchorFilesPromptBlock } = require('./task-anchor-files.js');
const { buildHubStatusGrounding } = require('./hub-status-grounding.js');
const { appendHistoryEvent } = require('./task-history.js');
const { stampTaskShape, shapeBlocksDecompose, preliminaryDecomposeDecision } = require('./task-shape.js');
const { findAcceptanceFailures, MISSING_ACCEPTANCE_MARKER } = require('./draft-stub-check.js');
const { requeuePriorWorkNote } = require('./requeue-prior-work-note.js');
const { checkKnownLeads, knownLeadPromptNote, knownLeadFollowUpNote, knownLeadResultLine } = require('./lib/known-lead-check.js');

// Extract file paths declared in a piece's "Files:" scope lines. Used by the stale-premise
// gate to determine which files a sub-task (or its siblings) are meant to create, so the
// staleness check can distinguish "expected to be created" from "truly missing".
function extractScopeFiles(task) {
  const scopeLines = task?.promptContext?.decomposedFrom?.pieces?.[0]?.scopeLines || [];
  const files = new Set();
  for (const line of scopeLines) {
    if (typeof line === 'string' && line.startsWith('Files:')) {
      const trimmed = line.slice('Files:'.length).trim();
      if (trimmed) files.add(trimmed);
    }
  }
  return files;
}

function extractSiblingScopeFiles(decomposeCtx) {
  const siblings = decomposeCtx?.pieces || [];
  const files = new Set();
  for (const sib of siblings) {
    const scopeLines = sib?.scopeLines || [];
    for (const line of scopeLines) {
      if (typeof line === 'string' && line.startsWith('Files:')) {
        const trimmed = line.slice('Files:'.length).trim();
        if (trimmed) files.add(trimmed);
      }
    }
  }
  return files;
}

// A leaf that blows a full tier-3 budget with zero edits is auto-decomposed as a backstop
// (the preliminary check in local-draft.js should catch most of these first). Bounded: a
// child that was auto-decomposed and STILL exhausts gets one more split, then falls
// through to the existing retry -> escalate path.
const MAX_AUTO_DECOMPOSE = Number(process.env.AGENT_MANAGER_MAX_AUTO_DECOMPOSE) || 2;

// 2026-08-31 (bra-1788142124203): raised 20 -> 35. A real tier-3 run hit the old 20-turn
// cap having made 13 tool calls -- all read-only orientation, zero edits -- and blocked
// before it could implement anything. 35 turns is ~9 min at the observed ~15s/turn,
// comfortably inside dead-process-check.js's 1680s (28 min) zombie threshold. Env
// override still wins.
const LOCAL_AGENTIC_WRITE_MAX_TURNS = Number(process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE_MAX_TURNS) || 35;
// Escalation carries (owner 2026-12-10: "remove the turn limit for sonnet and opus in regards to these carries rather than trying to find a cap that fits"):
// a draft whose lane runs claude-sonnet-* or claude-opus-* (LOCAL_MODEL, the lane's effective model: every carry switches the lane to it) gets no turn limit, none of the small-model pressure (the turn-budget line, the "stop exploring" and leaf nudges, the pre-implementation
// scope gate, the split-when-large advice) and one safety instead: the run ends when the model repeats the same read-only call CARRY_REPEAT_STOP times in a row.
const CARRY_MODEL_RE = /^claude-(sonnet|opus)/i;
const CARRY_REPEAT_STOP = 3;
// No turn cap for every Claude model (owner 2026-12-10: "Maybe we should start running haiku without a turn limit. We should absolutely track how many turns
// it takes though."): a lane on claude-* (Haiku included) runs uncapped with the repeat stop and no turn-budget pressure; the turns each run took are kept on
// the task (implementTurns) and in the implement-done history line, as well as in model-stats (turns_used). Local models keep the 35-turn cap. The escalation
// extras (no scope gate, no split advice, the escalation prompt line) stay for Sonnet and Opus carries only.
const UNCAPPED_MODEL_RE = /^claude-/i;
function isUncappedRun(env = process.env) {
  const name = String((env && env.LOCAL_MODEL) || '').trim();
  return UNCAPPED_MODEL_RE.test(name) || isRentedModel(name, { env });
}
// The tool-loop limits of one implement run: a carry gets no turn cap, the repeat stop and none of the nudges; any other run keeps the small-model settings.
// uncapped (any claude-* lane): no turn cap, the repeat stop, no "stop exploring" nudge. carry (Sonnet/Opus) also drops the leaf push (an escalation implements).
function runLimits(task, carry, uncapped = carry) {
  if (!uncapped) return { maxTurns: LOCAL_AGENTIC_WRITE_MAX_TURNS, repeatStop: 0, nudgeToEditEarly: true, leafMustEdit: leafDecomposeLocked(task) };
  return { maxTurns: Infinity, repeatStop: CARRY_REPEAT_STOP, nudgeToEditEarly: false, leafMustEdit: carry ? false : leafDecomposeLocked(task) };
}

// The lane's own model decides, never the task: a task keeps a carryModel after its carry is requeued to wok, and a Haiku or local lane that drafts it next
// must keep its limits (2026-12-10: seen on a requeued carry). task is kept in the signature for callers.
// What one implement run took, kept on the task for the history line and the dashboard: { turnsUsed, model, cap (null = none), stoppedBy (null, or the
// forced-summary reason: 'repeat', 'context', 'turns') }.
function implementTurnsOf(result, cap, env = process.env) {
  const turnsUsed = result && Number.isFinite(Number(result.turnsUsed)) ? Number(result.turnsUsed) : null;
  return { turnsUsed, model: String((env && env.LOCAL_MODEL) || '') || null, cap: Number.isFinite(cap) ? cap : null, stoppedBy: result && result.forcedSummary ? (result.forcedSummaryReason || 'summary') : null };
}

// Injected I/O for stale-premise.js's buildStalePremiseReport: exists = the cited path is in the repo; ground = where a file of that basename is (or undefined).
function stalePremiseHelpers(repoRoot) {
  return {
    exists: (p) => fs.existsSync(path.join(repoRoot, p)),
    ground: (p) => {
      try {
        const hits = require('./fact-checker.js').findByBasename(repoRoot, path.basename(p), 10) || [];
        return hits.map((h) => path.relative(repoRoot, h).replace(/\\/g, '/')).find((r) => r === p || r.endsWith('/' + p));
      } catch { return undefined; }
    },
  };
}

// Appends the re-grounding report to this pass's prompt (only when a line-overshoot finding was reported; '' = unchanged prompt).
function withStalePremise(prompt, text) {
  if (!text) return prompt;
  return `${prompt}\n\nSTALE PREMISE (re-ground before you edit): a line number this task cites is past the end of its file. The code moved, or the number belongs to another file the task names; find the code by its name.\n${text}`;
}

function isCarryRun(task, env = process.env) {
  const name = String((env && env.LOCAL_MODEL) || '').trim();
  return CARRY_MODEL_RE.test(name) || isRentedModel(name, { env });
}

// Threshold for "premature" budget exhaustion: a pass that burns its budget but used
// fewer than this fraction of its turns is considered to have ended early enough that a
// single in-pass resume (with the remaining turns) is worth attempting. 80% of 35 is 28
// turns -- enough that the model did real orientation work but not enough that we should
// assume it was stuck. The prior pass's decompose backstop already handles the case where
// the model used the full budget without producing a diff; this gate is for the case
// where it was genuinely on-track but ran out of turns mid-edit.
const PREMATURE_BUDGET_EXHAUSTED_FRACTION = 0.8;

// Time-budget line for the prompt (2026-10-19, brain-dump 1895, harness-derived: the competition harness lists every active limit
// up front). The prompt already states the turn budget; it did not state that ONE TURN is a model call with a hard ceiling
// (local-tool-client.js REQUEST_TIMEOUT_MS: 240 s, 900 s on a slow endpoint, LOCAL_TIMEOUT_MS overrides), past which the whole
// call is lost as an OLLAMA_TIMEOUT. Measured over the 14 days to 2026-10-19: timeout outcomes on 9.3% of worker-3090 attempts
// (33 of 356), 10.6% of worker-p40 (17 of 161), 0.8% of worker-rx580 (5 of 612). A prompt can only influence how long the model
// spends in one turn, so the line gives the real number and a concrete instruction. Default OFF (AGENT_MANAGER_PROMPT_BUDGET_BLOCK);
// the capability ledger stamps the switch on every attempt so capability-ledger.js --budget-block can compare timeout rates with it
// on and off. Deliberately NO budget-status tool: every tool call in this loop is a whole model turn (up to that same ceiling) and
// counts against LOCAL_AGENTIC_WRITE_MAX_TURNS, so a "free" status call would cost more than this sentence saves.
function budgetBlockEnabled() {
  const v = String(process.env.AGENT_MANAGER_PROMPT_BUDGET_BLOCK || '').trim().toLowerCase();
  return v === 'on' || v === '1' || v === 'true';
}

function buildTimeBudgetLine(timeoutMs = REQUEST_TIMEOUT_MS) {
  const seconds = Math.max(1, Math.round(Number(timeoutMs) / 1000));
  return `TIME BUDGET: each of your turns is ONE model call that is cut off after about ${seconds} seconds on this machine; a turn that thinks or writes past that is lost entirely and counts as a failed attempt, however good the answer was going to be. Keep your thinking to a few sentences, prefer calling a tool over planning at length, and split a large change into several small edit_file calls. (The number of turns is limited separately, above; a run_bash command has no time limit: it is ended only when it is stuck, with no output and no disk activity, so a long command must show progress as it runs.)`;
}

// RETRY_ORIENT_TURN_LIMIT (2026-09-15, brain-dump bd-1789433484128, "pipeline hardening
// 1/5"): a retry whose prompt already carries a substantive priorAttemptAnalysisBlock (a
// prior attempt's own verified file/line findings, fed forward specifically so this pass
// does not need to re-investigate) gets a much smaller orientation window than a
// cold-start attempt -- see runPlanWithTools' own header on orientTurnLimit for why. Root-
// caused live: repeated real incidents (apply-task.test.js's guard tests took 6 attempts,
// each re-deriving the same already-known facts) where the model kept re-verifying
// despite the prior findings sitting right there in its context -- a compliance gap the
// prompt wording alone did not close. Small but non-zero: still enough turns for a quick
// sanity-confirm of the carried-forward facts before the nudge fires, per the prompt's own
// instruction ("confirm them quickly, then GO EDIT").
const RETRY_ORIENT_TURN_LIMIT = Number(process.env.AGENT_MANAGER_AGENTIC_RETRY_ORIENT_TURNS) || 3;

// Tool-session telemetry (HUB1288): records whether any tool results were received during
// the agentic pass. Fields:
//   toolsEnabled           - was the tier allowed to use tools? (false on kill-switch)
//   toolClientInitialized  - did runPlanWithTools start with a working tool client?
//   toolCallCount          - total tool calls the model made
//   toolResultCount        - tool calls that returned a result (non-null)
//   toolFailureReason      - null | 'no-tool-results' (tools enabled + initialized but
//                            zero results came back)
// This is the data layer read by src/infra-fault-detector.js's classifySession() and
// src/tool-loop-audit.js's worker-infra-fault BLOCKER-TYPE tag.
function buildToolSessionTelemetry({ toolsEnabled, toolCallLog, toolClientInitialized }) {
  const toolCalls = Array.isArray(toolCallLog) ? toolCallLog : [];
  const toolCallCount = toolCalls.length;
  const toolResultCount = toolCalls.filter((c) => c && c.result != null).length;
  const toolFailureReason = (toolsEnabled && toolClientInitialized && toolCallCount > 0 && toolResultCount === 0)
    ? 'no-tool-results'
    : null;
  return {
    toolsEnabled: !!toolsEnabled,
    toolClientInitialized: !!toolClientInitialized,
    toolCallCount,
    toolResultCount,
    toolFailureReason,
  };
}

function isEnabled() {
  return process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE !== 'false';
}

// AC-13a (2026-09-06, from a real pipeline_forensics_fix candidate -- Docs/
// PIPELINE_FIX_CANDIDATES.md's AC-17): a task whose ask/plan text fundamentally requires
// an external-state operation (creating a remote repo, deploying/publishing, git remote
// push/clone, credentials/API keys, a third-party network call) is structurally
// impossible for this tier's isolated worktree + bwrap sandbox to perform -- it will burn
// the full LOCAL_AGENTIC_WRITE_MAX_TURNS budget on read-only orientation or a partial
// edit, then land in the decompose backstop or a needs-clarification verdict anyway. This
// is knowable before the first model call, in O(markers) string work. Each marker carries
// a human-readable label (not a dumped regex source) so the blockedReason names the actual
// pattern that matched.
// 2026-09-08, Grimmethy: "Next blocked task" -- root-caused live (adhoc-brain-dump-bd-
// ...-reviewer-3-3-real-inconclusive-votes-are...): a task about tightening a review-vote
// config threshold, with NOTHING external-dependency-shaped in it at all, got wrongly
// blocked because its own PLAN mentioned "token counts" (this codebase's own pervasive
// LLM-metrics vocabulary -- prompt_eval_count/eval_count/promptTok/evalTok, used
// constantly in agent-manager's OWN self-referential tasks) and the bare `\btokens?\b`
// marker below couldn't distinguish that from an AUTH token. DSPy check (per instruction,
// same principle as the two fixes earlier today): dspy.ai's Signature docs favor a typed
// Literal constraint that "pins down" a value so the model can't drift outside a small,
// unambiguous set, over free-text matching that has to disambiguate an overloaded word
// after the fact -- this heuristic runs BEFORE any model call so there's no Literal field
// to constrain, but the same discipline applies to the regex itself: "tokens?" bare is
// exactly the ambiguous case a Literal type would forbid, so it's now qualified the same
// way "api[\s_-]?keys?" already was (never a bare "key").
const EXTERNAL_DEP_MARKERS = [
  // 2026-12-13: all 5 records this gate had stopped were false positives. A repo ask needs an article or 'new' (bare 'Create repo' is a button name), and
  // a git-remote ask needs a command ('the git remote cannot be reached' describes a condition).
  { label: 'creating a new repo', severity: 'hard', re: /\b(create|init)\s+(?:(?:a|an|the)\s+(?:new\s+)?|new\s+)(git\s+)?repo(sitory)?\b/i },
  { label: 'hosting/deploying/publishing', severity: 'hard', re: /\b(host|deploy|publish)\s+(at|to)\s+\S/i },
  // HUB0959-02: a git-remote hit also needs an imperative action form in the scoped text (isGitRemoteAction), so a bare mention of the remote
  // ('the origin remote', 'git remote -v output') no longer blocks.
  { label: 'a git remote operation', severity: 'hard', re: /\bgit\s+(push|clone|remote\s+(add|set-url))\b/i, confirm: isGitRemoteAction },
  { label: 'credentials/API keys/tokens/secrets', severity: 'soft', re: /\b(credentials?|api[\s_-]?keys?|secrets?|(?:api|auth(?:entication)?|access|bearer|session|oauth|personal[\s_-]access)[\s_-]?tokens?)\b/i },
  // 2026-09-11 (screaminggoatclubmt, from two real blocked hub-children -- adhoc-add-
  // node-test-coverage-for-scopecomplexitygate-1789097760618-2 and adhoc-exclude-turn-
  // limit-exhaustion-from-the-retry-loop-1788877276899-1): the bare `\bnetwork\b`/
  // `\binternet\b` alternative matched the word on its own, with no requirement that it
  // actually describe a dependency THIS task has. Root-caused live: one task's own
  // acceptance criteria said "does not depend on network access" (a NEGATION -- the task
  // explicitly disclaims the dependency the marker then credited it with), the other
  // named "network" only inside a parenthetical listing pre-existing retryable error
  // categories ("errors (network, timeout, ...)"), describing code that already exists,
  // not a new call this task must make. Same shape as the "tokens" false-positive fixed
  // 2026-09-08 above: a bare vocabulary word that also has an innocuous, common
  // in-repo/in-plan usage. Fixed two ways, same as that precedent: (1) require an actual
  // dependency-shaped qualifier after network/internet (access/call/request/connectivity/
  // outage) rather than the bare word alone -- "errors (network, timeout, ...)" no longer
  // matches; (2) a shared negation guard (isNegatedMatch, below) skips any marker whose
  // match is preceded nearby by a negation cue -- "does not depend on network access"
  // no longer matches. The negation guard is applied to every marker, not just this one,
  // since a task text saying "this does NOT need git push" or "no credentials required"
  // would be the identical false-positive shape for any of them.
  { label: 'a network/third-party service call', severity: 'soft', re: /\b(network|internet)\s+(access|call|request|connectivity|connection|outage|dependency)\b|\bexternal\s+api\b|\bthird[\s_-]?party\s+service\b/i },
];

// Negation cues that, appearing shortly before a marker match, mean the surrounding text
// is disclaiming the dependency rather than requiring it ("does not depend on network
// access", "no credentials needed", "without a third-party service"). A short fixed
// window (not a full-sentence parse) is deliberate: cheap, and every real false positive
// found so far had the cue within a few words of the match.
const NEGATION_LOOKBACK_CHARS = 40;
const NEGATION_RE = /\b(not|n't|no|without|never|cannot|can't|doesn't|does not|didn't|won't|isn't|aren't)\b/i;

function isNegatedMatch(text, matchIndex) {
  const windowStart = Math.max(0, matchIndex - NEGATION_LOOKBACK_CHARS);
  return NEGATION_RE.test(text.slice(windowStart, matchIndex));
}

// Real field names, verified against this repo's actual task shape -- NOT task.ask/
// task.plan (no such fields exist anywhere in this codebase): task.title +
// task.promptContext.rawText are the real "ask" text (see buildWriteAgenticPrompt's own
// `Title: ${task.title}` / `ctx.rawText` usage just below), task.planResponse /
// task.lastGoodPlan is the real plan-pass output (see local-draft.js's draftPlan()).
// 2026-10-07 (blocked class B: HUB0018-01, bd-1791098464493 updateItem, bd-1791128943154
// Promise.allSettled, bd-1791200686856 ensureDriveToken -- all ordinary code edits, third
// patch of this same heuristic): the regexes match WORDS, so identifiers and prose that
// merely mention a credential (credential.idToken, an existing "auth token" variable, "the
// network call itself failed", access_token inside a pasted snippet) blocked real code
// tasks before any model call. Three changes: (1) code fences/inline code spans are stripped
// before matching -- an identifier in code is a reference to existing code, not a request;
// (2) the plan echo is no longer scanned, only the task's own ask (title + rawText) -- the
// plan just repeats whatever the ask said, so it could only add false positives; (3) markers
// carry a severity: 'hard' ones (new repo, hosting, git remote) describe an operation the
// sandbox truly cannot perform and always block; 'soft' ones (credentials, network) are
// ambiguous vocabulary and only ADVISE by default. AGENT_MANAGER_EXTERNAL_DEP_MODE =
// block (hard+soft block) | advisory (default) | off.
function externalDepMode() {
  const m = String(process.env.AGENT_MANAGER_EXTERNAL_DEP_MODE || 'advisory').trim().toLowerCase();
  return m === 'block' || m === 'off' ? m : 'advisory';
}

function stripCodeForGate(text) {
  return String(text || '').replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

// 2026-10-30 (questforge deploy-kit task, blocked twice as 'a git remote operation'): a task whose deliverables are FILES TO WRITE can describe
// what a guide or script should SAY ("5. Docs/DEPLOY.md: ... step by step: copy the app (git clone or rsync ...)"). That is content for a file,
// not an operation the task performs. Two signals must both hold, so a genuine instruction is never exempted: (1) the task declares files to
// create (a `Files:` line, `WHAT: create ...`, or `create ... ONLY`), and (2) the match sits on a line that is the description of one named
// document ("<path>.md: ..." or "guide:" at the start of the line, optionally after a list marker).
function taskDeclaresFilesToCreate(text) {
  return /^\s*Files:\s*\S/m.test(text) || /\bWHAT:\s*create\b/i.test(text) || /\bcreate\b[^\n]{0,300}\bONLY\b/i.test(text);
}

const DOC_DESCRIPTION_LINE_RE = /^\s*(?:[-*]\s+|\d+[.)]\s+)?(?:[`'"]?[\w./-]*\.(?:md|txt|rst|sh|service|template|example|ya?ml|json)[`'"]?|(?:the\s+)?(?:deploy\s+)?(?:guide|readme|runbook|docs?|documentation))\s*:/i;

function isDocContentMention(text, matchIndex) {
  if (!taskDeclaresFilesToCreate(text)) return false;
  const lineStart = text.lastIndexOf('\n', matchIndex) + 1;
  return DOC_DESCRIPTION_LINE_RE.test(text.slice(lineStart, matchIndex));
}

// 2026-10-30 (HUB0256-01, 'map git push --delete errors containing "denied"'): a marker followed by a noun that names the RESULT of the command
// (errors, output, failures, ...) describes handling that result, not performing the operation. After the match the text may carry flags
// (--delete, -f) and up to 3 plain words before that noun. Genuine instructions ('git push origin main after the edit', 'git push --force')
// have no such noun and keep blocking.
const RESULT_NOUN_RE = /^(?:\s+-{1,2}[\w-]+)*(?:\s+[\w'"-]+){0,3}?\s+(?:errors?|failures?|output|messages?|exit codes?|stderr|responses?)\b/i;

function isResultHandlingMention(text, matchIndex, matchLength) {
  return RESULT_NOUN_RE.test(text.slice(matchIndex + matchLength, matchIndex + matchLength + 80));
}

// A hit inside double quotes on its own line is a phrase being talked about ('was read as "create a repo"'), not a request. Seen 2026-12-13: a task
// to add filing checks was blocked by the very false positive it quoted. Only double quotes: apostrophes are ordinary prose.
function isQuotedMention(text, matchIndex, matchLength) {
  const lineStart = text.lastIndexOf('\n', matchIndex) + 1;
  const lineEnd = text.indexOf('\n', matchIndex);
  const before = text.slice(lineStart, matchIndex);
  const after = text.slice(matchIndex + matchLength, lineEnd === -1 ? text.length : lineEnd);
  const inStraight = (before.split('"').length - 1) % 2 === 1 && after.includes('"');
  const inCurly = before.lastIndexOf('\u201c') > before.lastIndexOf('\u201d') && after.includes('\u201d');
  return inStraight || inCurly;
}

function isIgnorableMention(text, m) {
  return isDocContentMention(text, m.index) || isResultHandlingMention(text, m.index, m[0].length) || isQuotedMention(text, m.index, m[0].length);
}

function firstGenuineMatch(marker, text) {
  const re = new RegExp(marker.re.source, marker.re.flags.includes('g') ? marker.re.flags : marker.re.flags + 'g');
  const matches = [...text.matchAll(re)];
  if (!matches.length || isNegatedMatch(text, matches[0].index)) return null;
  if (!isIgnorableMention(text, matches[0])) return matches[0];
  return matches.slice(1).find((m) => !isNegatedMatch(text, m.index) && !isIgnorableMention(text, m)) || null;
}

// Pure classifier: the first non-negated marker hit in the task's own ask, or null.
// HUB0959-02: the markers run against what the task ASKS FOR (externalStateScope: its WANTED:/ACCEPTANCE: sections or structured acceptance
// or target files; title + rawText when it has none), not against SAW/COST prose that only describes the problem. A marker with a `confirm`
// function also needs that function to accept the scoped text.
function classifyExternalDependency(task) {
  const text = stripCodeForGate(externalStateScope(task));
  for (const marker of EXTERNAL_DEP_MARKERS) {
    if (marker.confirm && !marker.confirm(text)) continue;
    if (firstGenuineMatch(marker, text)) return { label: marker.label, severity: marker.severity };
  }
  return null;
}

// The BLOCKING decision under the current mode: a label, or null (nothing to block on).
function detectExternalDependency(task, { mode = externalDepMode() } = {}) {
  if (mode === 'off') return null;
  const hit = classifyExternalDependency(task);
  if (!hit) return null;
  return hit.severity === 'hard' || mode === 'block' ? hit.label : null;
}

// The advisory label: a soft hit that did not block (advisory mode only).
function externalDependencyAdvisory(task, { mode = externalDepMode() } = {}) {
  if (mode !== 'advisory') return null;
  const hit = classifyExternalDependency(task);
  return hit && hit.severity === 'soft' ? hit.label : null;
}

// A task whose target is a file the file-length-scan watchdog already flagged as
// oversized (queue/file-length-flags.json -- ANY flagged file, not hardcoded to one path)
// AND whose text names >=3 distinct endpoint paths (/api/... or /plugins/...) OR hits
// >=3 distinct subsystem keywords (catalog/install/update/uninstall/ui/frontend) is a
// scope that has historically blown a full tier-3 turn budget in one pass (a single big-
// file edit touching 3+ routes or subsystems is a decompose candidate, not an atomic
// leaf). Pure, O(text) string work, runs BEFORE the first model call -- on EVERY pass,
// retry included, since it's the only Layer-A check still active once the generic
// preliminary check (draft-context.js) starts skipping itself on `localRejectCount`.
//
// 2026-09-14 (generalized off a hardcoded python/dashboard/app.py anchor -- research
// finding: that file was ~8,000 lines when this gate was written, and file-decompose
// work the same day took it to 4,457; a gate pinned to one shrinking file provides zero
// protection to every OTHER large file a retried task might target). The anchor must
// still come from prefetchedPaths, not just be NAMED in the task text -- prefetchedPaths
// is the orient/grep pass's own confirmation that this file is actually relevant, and
// scope-complexity-gate.test.js locks down that a file merely mentioned in prose (never
// prefetched) must NOT trip the gate, same as before this change. What generalizes is
// only WHICH prefetched file counts: any file file-length-scan currently has flagged
// (queue/file-length-flags.json), via decompose-loop-autoroute.js's own oversizedFiles()
// -- the same "is this file currently oversized" source the reactive file-decompose
// sweep already trusts, so there is one definition of that, not two.
const SCOPING_SUBSYSTEM_KEYWORDS = ['catalog', 'install', 'update', 'uninstall', 'ui', 'frontend'];

function scopeComplexityGate(task) {
  const ctx = (task && task.promptContext) || {};
  const text = [task && task.title, ctx.rawText, task && (task.planResponse || task.lastGoodPlan)]
    .filter(Boolean).join(' ');
  const prefetched = Array.isArray(ctx.prefetchedPaths) ? ctx.prefetchedPaths : [];
  let anchor = null;
  try {
    const { pipelineDir } = getConfig();
    const oversized = oversizedFiles(pipelineDir);
    anchor = prefetched.find((p) => oversized.has(p)) || null;
  } catch { /* no pipeline dir / no flags file yet -- treat as no anchor, not an error */ }
  if (!anchor) return { shouldDecompose: false };
  const endpointRe = /\/(?:api|plugins)\/[A-Za-z0-9_\-/]+/g;
  const endpoints = new Set(text.match(endpointRe) || []);
  const lower = text.toLowerCase();
  const keywords = new Set(SCOPING_SUBSYSTEM_KEYWORDS.filter((k) => lower.includes(k)));
  if (endpoints.size >= 3 || keywords.size >= 3) {
    return {
      shouldDecompose: true,
      reason: `scope-complexity-gate: anchor ${anchor} (flagged oversized) present with ${endpoints.size} endpoint path(s) and ${keywords.size} subsystem keyword(s)`,
    };
  }
  return { shouldDecompose: false };
}

// Same shared kill switch runPlanWithTools({allowWrite}) checks (queue/.chat-write-tools-
// disabled). Checked here too so a disabled tier returns a clean decline instead of
// letting runPlanWithTools silently drop to its no-tools fallback (a plain completion,
// useless for a draft).
function writeToolsDisabled() {
  try {
    const { pipelineDir } = getConfig();
    return fs.existsSync(path.join(pipelineDir, 'queue', '.chat-write-tools-disabled'));
  } catch {
    return false;
  }
}

function localDraftModelLabel() {
  return process.env.LOCAL_MODEL;
}

// The blind plan from runPlanPass (task.planResponse), handed to tier 3 as a starting
// point. WITHOUT the disclaimer, tier 3 previously started cold and burned its whole turn
// budget re-grepping for targets the plan already named -- but the plan is a no-tool
// completion (see runPlanPass), so its file paths / line numbers / "already exists" claims
// are guesses and are frequently stale. The disclaimer keeps the model from trusting them
// blindly while still giving it a map. Returns '' when there is no plan.
function blindPlanBlock(task) {
  const plan = task && typeof task.planResponse === 'string' ? task.planResponse.trim() : '';
  if (!plan) return '';
  const lead = task && task.planWasGrounded
    ? 'A PLAN for this task was drafted earlier with LIMITED file access -- a deterministic grep plus the specific files the task names. The paths and symbols it cites are likely real, but line numbers may be stale and anything beyond the shown files is unverified. Confirm with read_file / grep_codebase before you rely on it; where the plan and the real code disagree, the real code wins.'
    : 'A PLAN for this task was drafted earlier by a separate pass that could NOT read any files. Use it as a map of intent and rough shape -- but every path, line number, function name and "already exists / does not exist" claim in it is UNVERIFIED. Confirm each against the real code with read_file / grep_codebase before you rely on it; where the plan and the real code disagree, the real code wins.';
  return [lead, '', plan, ''].join('\n');
}

// The read-only investigation tier 2 already did (task._priorInvestigation, built by
// draftAdhocBranch from the declined tier-2 result). Tier 2 spends real turns reading files
// and grepping; without this, tier 3 repeats all of that from scratch and runs out of
// budget before it edits anything. Returns '' when tier 2 produced nothing worth carrying.
// The task's stated definition of done (acceptance-criteria.js). Tier 3 must check each and
// report it in an "Acceptance:" block (parsed by agentic-draft-common.js). '' when none.
function acceptanceCriteriaBlock(task) {
  const ac = task && Array.isArray(task.acceptanceCriteria) ? task.acceptanceCriteria : [];
  if (!ac.length) return '';
  return [
    'ACCEPTANCE CRITERIA -- the change is NOT done until every item below is satisfied:',
    ...ac.map((c, i) => `${i + 1}. ${c}`),
    '',
    'Before you finish, run a concrete check for EACH item (a command, a grep, a test) and note its real result. You will report these in an "Acceptance:" block (see the RESOLUTION: implemented contract below).',
    '',
  ].join('\n');
}

function priorInvestigationBlock(task) {
  const inv = task && typeof task._priorInvestigation === 'string' ? task._priorInvestigation.trim() : '';
  if (!inv) return '';
  return [
    'PRIOR INVESTIGATION -- a read-only pass already explored this task. Treat it as a map to build on, NOT as verified conclusions: it did not reach a decision, and its own reads may be incomplete. Start from what it already found rather than re-grepping the tree from scratch, then go make the change.',
    '',
    inv,
    '',
  ].join('\n');
}

// Prior orientation (HUB0558): carries the grep hits and already-read files from a real prior draft attempt so the model does not re-orient from scratch. Returns '' unless the task was seeded from a prior attempt AND has a non-empty _planGrounding. Null entries are skipped; if both lists are empty the heading still renders with no entries.
function priorOrientationBlock(task) {
  if (!task || task._seededFromPrior !== true) return '';
  const g = task._planGrounding;
  if (!g || typeof g !== 'object' || Object.keys(g).length === 0) return '';
  const grepHits = Array.isArray(g.grepHits) ? g.grepHits : [];
  const readFiles = Array.isArray(g.readFiles) ? g.readFiles : [];
  const lines = ['Prior orientation -- a real prior draft attempt on this task already located the following:', ''];
  lines.push('Grep hits (file:line):');
  for (const h of grepHits) if (h) lines.push(`- ${h.file}:${h.line}`);
  lines.push('', 'Already-read files:');
  for (const f of readFiles) if (f) lines.push(`- ${f.path}`);
  lines.push('', 'Do NOT re-grep or re-read the items listed above. Treat them as verified starting points and go make the change.', '');
  return lines.join('\n');
}

// See hub-status-grounding.js's own header for the real incident this closes. Computed
// fresh on every call (never cached on the task), unlike the plan pass's own transient
// _planGrounding field, since this is the pass that actually produced the wrong
// conclusion in the real incident and must not depend on another pass's own lifecycle.
function hubStatusGroundingBlock(task) {
  let grounding;
  try {
    grounding = buildHubStatusGrounding(task);
  } catch (e) {
    return ''; // best-effort -- never let a grounding failure block the real draft
  }
  if (!grounding) return '';
  return `${grounding}\n`;
}

// A task carrying promptContext.decomposedFrom was itself split off a larger feature by a
// prior decompose pass; one carrying rescopedFromDecompose was re-scoped down to a single
// sub-task the model proposed. Either way it is a confirmed-atomic leaf -- offering it the
// "decompose / too large" escape hatch (which it then over-picks and dead-ends on) is
// exactly wrong.
const { isLeafTask } = require('./lib/task-leaf.js');
const { detectNoSplitDirective } = require('./lib/no-split-directive.js');
const { exactPatchOf } = require('./lib/exact-patch.js');

// A leaf is normally forbidden RESOLUTION: decompose (a prior split supposedly made it
// atomic). But that assumption is disproven the moment the leaf blows a full 35-turn pass
// with zero edits, has already tried to decompose on a prior pass, or has already been
// auto-decomposed once -- in those cases let it split again. MAX_AUTO_DECOMPOSE + review
// still bound runaway splitting.
function leafDecomposeLocked(task) {
  // An exact patch is never cut, whatever happened on earlier passes (lib/exact-patch.js).
  if (exactPatchOf(task)) return true;
  // A one-file-fix (task-shape.js) is treated like a confirmed-atomic leaf: decompose is off the table until it has burned a full turn budget.
  // So is a task whose text says "do not split" (lib/no-split-directive.js): the size check already obeys that line, and the builder could still cut it
  // (2026-12-28: a tested one-piece patch came back as five steps).
  const saysOnePiece = detectNoSplitDirective(task && task.promptContext && task.promptContext.rawText).forbidden;
  return (isLeafTask(task) || shapeBlocksDecompose(task) || saysOnePiece)
    && !(task && task.autoDecomposeCount)
    && !(task && task.turnBudgetExhaustedBefore)
    && !(task && Number(task.decomposeBlockCount) > 0);
}

// A prior tier-3 (local-agentic-write) attempt on this same task that ended WITHOUT an
// edit still produced a real final message -- often (see the /api/chat/inject forensics) an
// accurate, detailed spec of exactly the change, it just never committed to writing it.
// draft-attempt-record.js keeps that text on task.draftAttempts[].tiers[].response across
// reject-retry requeues. Feed the most recent one back so the next attempt starts from its
// own verified findings instead of re-orienting from scratch. Returns '' when there is none.
const { hasNoTurnCap, stripBudgetClaim } = require('./implement-stop-reason.js');

function priorAttemptAnalysisBlock(task) {
  const attempts = Array.isArray(task && task.draftAttempts) ? task.draftAttempts : [];
  let response = '';
  for (let i = attempts.length - 1; i >= 0 && !response; i--) {
    const tiers = Array.isArray(attempts[i] && attempts[i].tiers) ? attempts[i].tiers : [];
    for (let j = tiers.length - 1; j >= 0; j--) {
      const t = tiers[j];
      if (t && t.tier === 'local-agentic-write' && typeof t.response === 'string' && t.response.trim()) {
        response = t.response.trim();
        break;
      }
    }
  }
  if (hasNoTurnCap(task)) response = stripBudgetClaim(response);
  if (!response) return '';
  const CAP = 2500;
  return [
    'YOUR OWN PRIOR ATTEMPT at this task ended without making an edit. Here is the analysis it produced -- treat its file/line findings as verified starting points, confirm them quickly, then GO EDIT. Do not re-run the whole investigation.',
    '',
    response.length > CAP ? `${response.slice(0, CAP)}\n...[truncated]` : response,
    '',
    ...(hasNoTurnCap(task) ? ['That attempt had no turn limit: it did not run out of turns, and running out of turns is not a reason to stop now.', ''] : []),
  ].join('\n');
}

// Pre-filter flags (task.preFilterFlags, threaded onto the task by the sibling
// "wire pre-filter flags" pass in local-draft.js): deterministic checks
// run BEFORE this pass, with any flags they raised. Unlike the other blocks above this
// one is UNCONDITIONAL -- the header must always appear (an empty list is itself
// meaningful: it means every deterministic check passed), so it never returns ''.
function preFilterFlagsBlock(task) {
  const flags = (task && Array.isArray(task.preFilterFlags)) ? task.preFilterFlags : [];
  const lines = ['Here are the pre-filter flags (deterministic checks run before this pass):'];
  if (flags.length === 0) {
    lines.push('(none -- all deterministic checks passed)');
  } else {
    for (const f of flags) {
      lines.push('- ' + f.type + ' ' + f.detail);
    }
  }
  return lines.join('\n');
}

// orientTurnLimit override (2026-09-15): defaults to ORIENT_TURN_LIMIT, but a retry
// carrying a substantive priorAttemptAnalysisBlock passes RETRY_ORIENT_TURN_LIMIT instead
// -- see RETRY_ORIENT_TURN_LIMIT's own header. The prompt text must state whichever
// number is ACTUALLY enforced this pass (runPlanWithTools' nudge timing uses the same
// value, passed by the caller below), not always the cold-start default, or the model's
// own instructions would contradict when the nudge really fires.
function externalDepAdvisoryBlock(task) {
  const label = externalDependencyAdvisory(task);
  return label ? `Note: the task text mentions ${label}. Confirm this is an ordinary code edit before treating it as an external operation; if it truly needs a resource the sandbox cannot reach, answer RESOLUTION: needs-human-decision and name it.` : '';
}

// Adhoc tasks read their grounding through resolveGrounding (src/grounding-resolver.js), the same source the fact-check gate checks against.
// Non-adhoc tasks keep the inline fallback: resolveGrounding is adhoc-only by contract, so it cannot serve them.
function groundingTextFor(task, ctx) {
  if (task && (task.kind === 'adhoc' || task.domain === 'adhoc')) {
    return require('./grounding-resolver.js').resolveGrounding(task).content;
  }
  return requestText(ctx);
}

// The project's real test conventions (lib/test-framework.js) ride along on every write prompt for a task that concerns tests. Never throws.
function buildWriteAgenticPrompt(task, opts = {}) {
  const prompt = buildWriteAgenticPromptBase(task, opts);
  try { return require('./lib/implement-critique.js').withTestConventions(task, prompt); } catch { return prompt; }
}

// Review refuses a draft whose report holds an upper-case name with an underscore that is in neither the request nor the repo (src/fact-checker.js,
// checkGroundedValues). Builders coined such names as labels for exit codes and test runs. No example name here: a small model repeats it.
const NO_COINED_NAMES_RULE = 'In your report, do not make up upper-case names with underscores as labels for exit codes, test runs or results: review refuses a report with such a name when it is in neither the request nor the code. Write the result in plain words, for example: exit code 0, 12 tests passed.';

function buildWriteAgenticPromptBase(task, { orientTurnLimit = ORIENT_TURN_LIMIT, carry = false, uncapped = carry } = {}) {
  const ctx = task.promptContext || {};
  const leaf = leafDecomposeLocked(task);
  // decomposeDirective (2026-09-10, agentic-draft-common.js's resolveAgenticDraft): the
  // PRIOR pass on this same task was a bare no-changes-needed refusal with no real "already
  // covered" evidence -- a signal the ask is too broad for one implement pass (a "build a
  // whole feature" request), not that it is genuinely already done. Re-issuing the same
  // free-form prompt just produces the same refusal again (the original decompose-loop
  // incident this hub exists to fix). Force RESOLUTION: decompose on this re-issue instead
  // of repeating the standard advice -- takes priority over the leaf/non-leaf split above
  // since a leaf that hit this branch was wrongly scoped as atomic in the first place.
  const stillLostAdvice = task.decomposeDirective
    ? 'Answer RESOLUTION: decompose with a JSON array of 2-6 {title, rawText} sub-tasks that together cover the feature.'
    : leaf
      ? `If you are still lost about where to make the change after ${orientTurnLimit} turns, answer RESOLUTION: needs-human-decision AND name the one concrete fact you are missing -- do not keep grepping, and do NOT answer RESOLUTION: decompose.`
      : `If you are still lost about where to make the change after ${orientTurnLimit} turns, that is a signal to answer RESOLUTION: decompose or RESOLUTION: needs-human-decision, not to keep grepping.`;
  const tooLargeClause = task.decomposeDirective
    ? 'The prior pass on this task was a rejected refusal / no-changes-needed claim: the ask is too broad for one implement pass. Do NOT attempt a full implementation in this pass and do NOT make any code changes. This pass MUST answer RESOLUTION: decompose with a JSON array of 2-6 {title, rawText} sub-tasks covering the feature.'
    : leaf
      ? 'This task has already been scoped by a prior decompose pass to be implementable in ONE pass. If you genuinely cannot, answer RESOLUTION: needs-human-decision with the specific blocker -- do not answer RESOLUTION: decompose and do not leave a partial edit.'
      : carry
        ? 'This is an escalation: smaller models already failed this task, and it came to you to be implemented, so implement all of it in this pass, across as many files as it needs. Answer RESOLUTION: decompose only if parts of it truly have to land as separate merges, and then cover every deliverable.'
        : 'If the task is simply TOO LARGE to implement confidently in one pass (many files/subsystems, or you can tell you would run out of turns partway through), do NOT attempt a partial implementation and do NOT make any code changes. Instead split it into 2-6 smaller, independently-implementable pieces that together cover the original task. Each piece should touch ONE file; strongly prefer a NEW self-contained file/module over pieces that need edits scattered through a large existing file.';
  return [
    'You are implementing a real fix for a task submitted directly by a human, working inside a real git checkout of this repository on a fresh throwaway branch. You have real read/edit/write and shell (run_bash) tools against this checkout -- use them. run_bash commands are sandboxed and have no time limit: a command is ended only when it is stuck (no output and no disk activity; processor time does not count), do not wrap a command in `timeout`. A long command must show progress as it runs: do not pipe a long test run through `| tail` (it hides all output until the end), and use a reporter or option that prints each case as it finishes. Run the test files you changed and the test files that cover them, by name (e.g. `node --test src/x.test.js`, `npm test -- src/x.test.js`, `python3 -m unittest path/test_x.py`). Test-run rule: never the whole suite (`npm test` with no file, a bare `node --test`, `unittest discover` over a tree); run_bash refuses it and answers with the covering files to run instead. To judge whether a failure is yours, run that same file on the base copy. Never the whole suite.',
    GIT_OWNERSHIP_RULE,
    'Other registered repos on this machine (plugins and projects) are READ-ONLY and readable at their absolute paths: call list_roots to see them, then read_file / list_directory / grep_codebase (with root) or a read-only run_bash. You cannot write there, and you must never conclude a repo is absent from this machine without calling list_roots first. Do not cat .env, key, token or credential files in those repos.',
    'Use grep_codebase / read_file / list_directory for exploration -- they are faster and cheaper than shelling out' + (uncapped ? '' : ', and your turn budget is limited') + '. Prefer read_file with offset/limit to page a large file and grep_codebase to locate code; a quick `run_bash` `sed -n \'3600,3700p\' path` slice is fine for a fast look, just do not burn turns re-listing the tree. Reserve run_bash otherwise for the final targeted check on files you actually changed.',
    'Files here can be thousands of lines. read_file returns a WINDOW of lines: check `totalLines` and `nextOffset` in the result and re-call with a higher `offset` to page -- never assume the first window is the whole file. grep_codebase searches this repo\'s configured dirs (or a subpath, or "." for all); it is a literal substring / all-words match, not a regex, and returns matching lines only -- read_file around a hit for context.',
    uncapped
      ? 'NO TURN LIMIT: read whatever you need to understand the code, then make the edits, run the targeted checks and finish with exactly one RESOLUTION: line. The run only ends early if you repeat the same read with the same arguments several times in a row: the results above are real, use them instead of re-reading.'
      : `TURN BUDGET: you have about ${LOCAL_AGENTIC_WRITE_MAX_TURNS} turns total. Spend at most the first ~${orientTurnLimit} on orientation (grep/read/list). By then you MUST have either started editing with edit_file/write_file, or concluded with a RESOLUTION: line. Do not keep exploring past that -- a rough first edit you then fix is far better than running out of turns having changed nothing. ${stillLostAdvice}`,
    ...(budgetBlockEnabled() ? [buildTimeBudgetLine()] : []),
    '',
    `Title: ${task.title || ''}`,
    leaf ? 'This task is a CONFIRMED-ATOMIC LEAF: a prior decompose pass already split the larger feature and this is one indivisible piece. It MUST be implemented in this pass with edit_file / write_file. Do NOT answer RESOLUTION: decompose.' : '',
    ctx.decomposedFrom ? `(decomposed from parent task ${ctx.decomposedFrom})` : '',
    '',
    groundingTextFor(task, ctx),
    '',
    anchorFilesPromptBlock(task),
    hubStatusGroundingBlock(task),
    priorRejectionBlock(task),
    groundedOnlyBlock(Array.isArray(task.groundedPaths) ? task.groundedPaths : []),
    priorVerdictBlock(task),
    externalDepAdvisoryBlock(task),
    blindPlanBlock(task),
    priorInvestigationBlock(task),
    priorOrientationBlock(task),
    acceptanceCriteriaBlock(task),
    priorAttemptAnalysisBlock(task),
    preFilterFlagsBlock(task),
    'First, investigate whether this specific request is ALREADY satisfied by the CURRENT code -- read the real files. A commit or feature that MENTIONS the same topic is NOT proof this request is done. Two things especially: (a) if the request asks to EXTEND something ("X should ALSO ...", "WHEN Y, ALSO do Z", a reference to an existing UI element/endpoint), the base feature already existing is NOT enough -- the SPECIFIC delta being asked for must be present. (b) a feature with the same NAME may act on a DIFFERENT object than the one this request names. Before RESOLUTION: no-changes-needed you MUST enumerate every concrete object the request names and, for EACH, point at the specific CURRENT file:symbol that already implements it. If any one is not covered, this is NOT no-changes-needed -- implement the missing part (or ask, per below).',
    '',
    'If it is NOT already resolved and is a concrete, scoped change you can make confidently: implement it with edit_file / write_file. Read whatever real files you need first -- do not guess at code you have not looked at. Run a targeted check (py_compile / one test module) for what you changed before finishing, and fix any failure your own change introduced.',
    pythonTestCommandNote(),
    'An edit result may list the tests review will run for your changes. After your last edit, run each listed test; if one fails, fix it, or say why it already fails without your change.',
    '',
    tooLargeClause,
    '',
    'If implementing genuinely requires a PRODUCT/DESIGN DECISION only a human should make (which library/approach when none exists yet, what data to keep and for how long, which of several reasonable designs) -- NOT the same as too large, NOT the same as already resolved -- do not guess and do not falsely claim nothing needs to change. Stop and state the real open question(s). The Files line of a piece is where to look first, not a limit.',
    '',
    'When you are completely done, end your FINAL message with exactly one of these four lines (nothing after it on that line):',
    'RESOLUTION: implemented',
    'RESOLUTION: no-changes-needed',
    'RESOLUTION: decompose',
    'RESOLUTION: needs-human-decision',
    '',
    'If RESOLUTION: implemented -- follow with a short (2-4 sentence) plain-English summary of what you did.',
    NO_COINED_NAMES_RULE,
    ...(Array.isArray(task.acceptanceCriteria) && task.acceptanceCriteria.length ? [
      'Then, because this task has ACCEPTANCE CRITERIA, add an "Acceptance:" block after the summary: one line per criterion, as `<criterion> -- <the check you ran> -- <PASS or FAIL + a short real output snippet>`. Every criterion needs a real check with a real result, and the check is run AFTER your last edit (a check run before a later edit proves nothing about the final change). You have a shell: run the tests and commands yourself. `-- could not check --` is ONLY for what this sandbox cannot do (no network, no root, a service or machine that is not here); say which limit on that line. A test or command you could have run is not a could-not-check. ' + failsBeforeInstruction(),
    ] : []),
    '',
    'If RESOLUTION: no-changes-needed -- follow with a short summary, then an "Already covered:" block: one line per concrete object the request names, as `<object> -- <path>:<symbol>`. If you cannot fill in a real file:symbol for every object, it is NOT no-changes-needed.',
    '',
    // 2026-09-08, root-caused live: a real forced-summary decompose response got cut off
    // mid-string writing the SECOND sub-task's rawText (no closing quote/brace/bracket),
    // producing unparseable JSON that blocked the task -- this happens exactly when a
    // decompose answer is most likely: after the agentic loop has already burned through
    // most of its context budget, right where "a full, self-contained description ...
    // must not need the original task" pushes the model toward maximum verbosity with the
    // least room left to write it in. decomposedFrom already links every sub-task back to
    // this parent task, so full self-containment was never actually required -- bounding
    // length here removes the exact tension that caused the truncation.
    'If you split: copy each FAILURE STATES entry and the live-check line of the task word for word into the rawText of exactly one sub-task.',
    'If RESOLUTION: decompose -- follow it immediately with a JSON array of the sub-tasks, in exactly this shape. Each rawText should tell someone implementing just that piece what to do WITHOUT needing the original task open, but keep it to 2-4 sentences (a short paragraph, not an essay) -- a shorter sub-task that finishes beats a longer one that gets cut off:',
    '[{"title": "short imperative title", "rawText": "a 2-4 sentence description of just this piece"}, ...]',
    'You MAY add "after": N to a sub-task, where N is the 0-based index of an EARLIER sub-task in this same array, ONLY when the piece genuinely cannot start until that earlier one is merged -- e.g. it edits a file the earlier one creates. Omit "after" for pieces that can proceed independently (the common case).',
    'Each piece should touch ONE file; strongly prefer a NEW self-contained file/module over pieces that need edits scattered through a large existing file.',
    // 2026-09-12: a cheap complementary nudge, not the real enforcement -- see
    // apply-adhoc-diff.js's queueSubTasks/isVerificationOnlySubTask for the deterministic
    // backstop this pairs with (a task title's own leading verb still decides, regardless
    // of what this line achieves).
    'Every piece must be a real code change with its own diff. Do NOT create a separate piece whose only job is to run, confirm, verify, or check another piece\'s change -- that has no diff of its own and can never be completed by an implementation pass. Fold that check into the CODE-CHANGE piece\'s own rawText instead (e.g. "...then run `node --test X` and confirm it passes").',
    'Then a short (1-3 sentence) explanation of why you split it this way.',
    '',
    'If RESOLUTION: needs-human-decision -- the VERY NEXT line MUST be exactly one of these four (2026-09-08, root-caused live: free-text blocker descriptions were unreliably auto-classified by phrase-matching after the fact, so a real budget-exhaustion case worded differently than expected kept getting misrouted to a human as a "design question" -- this line removes the guesswork):',
    'BLOCKER-TYPE: design-question',
    'BLOCKER-TYPE: budget-exhausted',
    'BLOCKER-TYPE: infra-error',
    'BLOCKER-TYPE: missing-prerequisite',
    '-- design-question: implementing genuinely requires a product/design decision only a human should make (which of several reasonable approaches, what data to keep, etc). budget-exhausted: you know exactly what to do and how to do it, but ran out of turns/tool-calls before finishing the writes -- NOT a design question, even if you are unsure how to phrase that. infra-error: a tool or environment failure (a command that should work did not, a file operation failed) unrelated to any decision. missing-prerequisite: code, a file or an earlier piece this task needs is not on this branch yet, so the task cannot be built until it lands -- NOT an infra-error and NOT a design question; name the missing piece after the line.',
    'After the BLOCKER-TYPE line, follow with the specific open question(s) or blocker, plainly stated, and enough real context for a human (or a fresh pass, for budget-exhausted) to act without re-investigating. Then, if BLOCKER-TYPE is design-question AND the answer space is a small number of genuinely distinct choices, ALSO give 2-4 options in exactly this format:',
    'OPTIONS:',
    '1. <short label, under 8 words> :: <one-sentence description of what choosing this means>',
    '2. <short label, under 8 words> :: <one-sentence description of what choosing this means>',
    '(a free-text "Other" answer is always available separately -- do not add an "other" option yourself. If the answer space is open-ended, omit OPTIONS entirely. OPTIONS never applies to budget-exhausted or infra-error.)',
  ].join('\n') + (knownLeadPromptNote(task) ? '\n\n' + knownLeadPromptNote(task) : '');
}

// Copy-failed venv note (HUB1798473603960 follow-up): when this worktree's .venv was not copied and the repo has Python, tell the drafting model the copy
// failed and why, so the tests that need the repo's packages are reported as not run instead of claimed.
function copyFailedVenvNote(info, repoRoot) {
  const venv = info && info.venv;
  if (!venv || venv.copied !== false || !repoHasPython(repoRoot)) return '';
  return `\n\nThis worktree has no copy of the repo's .venv (${venv.reason}), so tests that import the repo's packages cannot run here. Report those tests as not run, with that reason, and do not build another environment.`;
}

// Backstop: instead of requeueing for ANOTHER doomed 35-turn pass, run a single-call
// decompose pass. Two triggers, both meaning "this model cannot land this in one pass":
//   - turnBudgetExhausted: a pass burned its whole budget without a single edit.
//   - decomposeBlockCount >= 2: the model answered RESOLUTION: decompose on two separate
//     passes but never produced usable sub-task JSON (agentic-draft-common.js counts it).
// Named and extracted 2026-09-14 (consolidation research: these were the two Layer-B
// "give up and split" triggers, already sharing one runDecomposePass call underneath a
// mode ternary -- pulling them into one function makes that a single thing to read,
// not two near-duplicate blocks 20 lines apart) -- no behavior change from the prior
// inline version.
//
// Fires on ANY give-up verdict, not just verdict.blocked: confirmed live 2026-09-02
// (second-brain note-graph, gpu-single-flight-lock, job-list) -- after two decompose
// blocks the model punts the 3rd pass to needs-human-decision (a no-RESOLUTION forced
// summary, or a real needs-human-decision), which is `blocked:false, needsClarification:
// true`, so this gate was skipped and the deterministic split never ran -- all three
// landed in needs-clarification/ with a placeholder non-question instead of a coordinator.
//
// Returns a verdict-shaped object to return from the caller on a successful split, or
// null if no split happened (caller should return the original verdict as-is).
// A continuation's prior edits are normally APPLIED to the fresh worktree (agentic-draft-common.js applyPartialDiff) and the requeue note says so.
// When applying them failed (the base moved), that note is wrong for this run: hand the model the diff as text and say plainly the edits are NOT
// on disk. Otherwise the prompt is unchanged.
function partialDiffFallbackPrompt(prompt, task, info) {
  const partial = info && info.partialDiff;
  if (!partial || partial.applied || typeof task.priorPartialDiff !== 'string' || !task.priorPartialDiff.trim()) return prompt;
  return `${prompt}\n\nCORRECTION: any note above saying a prior pass's edits are already applied does NOT hold for this run -- they could not be applied automatically. Re-apply them yourself, from this diff, then finish the remaining work:\n\n${capDiffForPrompt(task.priorPartialDiff).text}\n`;
}

// The block reason agentic-draft-common.js's resolveDecomposeZero gives a pass that said "decompose" and produced no
// usable sub-task JSON. Matched here (not a flag) so only that exact first-miss shape triggers the early split.
const NO_JSON_DECOMPOSE_MISS_RE = /no valid JSON array of \{title, rawText\} sub-tasks/;

async function runGiveUpSplit(task, verdict) {
  const autoN = Number(task.autoDecomposeCount) || 0;
  const repeatedDecompose = (Number(task.decomposeBlockCount) || 0) >= 2;
  // First-miss repair (2026-10-15): the FIRST "decompose, no usable JSON" pass (no partial-edit continuation chosen) used to
  // be requeued for a whole second agentic pass (~5 min) plus the requeue wait (~17 min observed) before this split ran.
  // Run the same single-call split now. AGENT_MANAGER_DECOMPOSE_REPAIR=off restores the old two-miss behaviour.
  const noJsonMiss = repairEnabled()
    && (Number(task.decomposeBlockCount) || 0) >= 1
    && !task.isAgenticContinuation
    && NO_JSON_DECOMPOSE_MISS_RE.test(String((verdict && verdict.blockedReason) || ''));
  const gaveUp = verdict.blocked || verdict.needsClarification;
  // A file-decompose child is already a single verbatim move -- splitting it again just
  // produces a hub of one sub-task and loops. If it can't land, it needs a human, not
  // another decompose pass.
  if (task.atomic || (shapeBlocksDecompose(task) && !task.turnBudgetExhausted) || !gaveUp || !(task.turnBudgetExhausted || repeatedDecompose || noJsonMiss) || autoN >= MAX_AUTO_DECOMPOSE) {
    return null;
  }
  const mode = task.turnBudgetExhausted ? 'post-exhaustion' : 'repeated-decompose';
  let split = await runDecomposePassIfAvailable(task, {
    mode,
    priorAttemptBlock: priorAttemptAnalysisBlock(task),
  });
  // Deterministic fallback for the "said decompose, gave nothing" shapes: split the task's own numbered plan steps when the
  // single-call pass produced nothing usable. Never for a turn-budget exhaustion (that path is unchanged).
  let splitSource = 'decompose-pass';
  if ((!split || split.subTasks.length < 2) && !task.turnBudgetExhausted && (repeatedDecompose || noJsonMiss) && repairEnabled()) {
    const mechanical = deterministicPlanSplit(task);
    if (mechanical) { split = mechanical; splitSource = 'plan-steps'; }
  }
  if (!split || split.subTasks.length < 2) return null;

  task.autoDecomposeCount = autoN + 1;
  if (splitSource === 'plan-steps') task.autoDecomposeSource = 'plan-steps';
  task.adhocResolution = 'decompose';
  task.subTaskProposals = split.subTasks;
  task.rawDiff = '';
  const why = task.turnBudgetExhausted
    ? 'a turn-budget-exhausted implement pass'
    : (repeatedDecompose
      ? 'two implement passes that both chose RESOLUTION: decompose without usable pieces'
      : 'an implement pass that chose RESOLUTION: decompose without usable pieces')
      + (splitSource === 'plan-steps' ? ', split mechanically from the plan\'s numbered steps' : '');
  task.implementResponse = `Auto-decomposed after ${why} (${split.subTasks.length} pieces).\n\n${verdict.blockedReason || ''}\n\n${formatSubTaskProposalsForReview(split.subTasks)}`;
  delete task.turnBudgetExhausted;
  delete task.retryableDraftBlock;
  delete task.rescopedRawText;
  // The give-up verdict may have stamped a needs-clarification routing on the task
  // (needs-human-decision / no-RESOLUTION forced summary) -- clear it so recordApplyOutcome
  // routes this to the decompose/coordinator path, not queue/needs-clarification/.
  delete task.needsClarification;
  // The pieces were written after a pass that had already landed these edits: carry them to the first piece (queueSubTasks) instead of
  // discarding them. The give-up verdict's own capture is the most complete (it includes everything applied at the start of that pass).
  const carried = verdict.capturedDiff || task.priorPartialDiff;
  if (carried) {
    task.carriedPartialDiff = carried;
    task.implementResponse += '\n\n(NOTE: the partial edits an earlier pass landed are CARRIED into the first sub-task\'s worktree; the pieces above describe what REMAINS on top of them.)';
  }
  delete task.priorPartialDiff;
  delete task.isAgenticContinuation;
  return {
    succeeded: true, blocked: false, resolution: 'decompose',
    response: verdict.response, toolCallLog: verdict.toolCallLog, turnsUsed: verdict.turnsUsed,
  };
}

/**
 * Adhoc tier-3, local. Same return contract as the (deleted) Claude draftAdhocImplement:
 * { succeeded, blocked?, blockedReason?, needsClarification? } plus a `reason` on a
 * "declined, try the next path" outcome. draftAdhocBranch calls this where the Claude
 * call used to be; a non-succeeded/declined result there means "block for human".
 *
 * @param {object} task
 * @param {object} [deps]
 * @param {function} [deps.runPlan] - defaults to local-tool-client.js runPlanWithTools.
 * @param {function} [deps.runInWorktree] - full override of the worktree run (tests).
 * @param {function} [deps.recordModelCall]
 */
async function draftAdhocViaLocalAgenticWrite(task, {
  runPlan = runPlanWithTools,
  runInWorktree,
  recordModelCall = defaultRecordModelCall,
} = {}) {
  // A deliberately-disabled tier is a clean block for a human, not an infra failure to
  // retry -- return the {succeeded:true, blocked:true} shape so draftAdhocBranch routes
  // the task to queue/blocked/ with a legible reason.
  if (!isEnabled()) {
    return { succeeded: true, blocked: true, blockedReason: 'local write-agentic adhoc tier is disabled (AGENT_MANAGER_LOCAL_AGENTIC_WRITE=false) and the cheaper local tiers could not complete this task -- needs a human.' };
  }
  if (writeToolsDisabled()) {
    return {
      succeeded: true,
      blocked: true,
      blockedReason: 'local write-agentic adhoc tier is disabled (queue/.chat-write-tools-disabled kill switch) and the cheaper local tiers could not complete this task -- needs a human.',
      toolSessionTelemetry: {
        toolsEnabled: false,
        toolClientInitialized: false,
        toolCallCount: 0,
        toolResultCount: 0,
        toolFailureReason: null,
      },
    };
  }

  // AC-13a: bail before spending a single turn on a task that's structurally impossible
  // for this sandbox -- see EXTERNAL_DEP_MARKERS/detectExternalDependency's own header.
  const extDep = detectExternalDependency(task);
  if (extDep) {
    return {
      succeeded: true,
      blocked: true,
      blockedReason: `task requires external-state operation (${extDep}) that the local sandbox cannot perform -- needs a human to provision the resource first.`,
      needsClarification: {
        reason: 'external-dependency',
        openQuestions: [`This task references an external resource (${extDep}). Please confirm: (a) the resource already exists and its URL/credentials, or (b) you want it created, in which case this must be handled outside the local sandbox.`],
      },
    };
  }

  // Contradictory-literal-acceptance gate (2026-09-15, brain-dump bd-1789433484492,
  // "pipeline hardening 5/5"): a task can mandate an exact multi-line literal to write
  // AND separately demand an exact-phrase grep check that the literal, as specified,
  // structurally cannot satisfy (the phrase spans a line boundary the mandated text
  // itself introduces) -- no draft attempt could ever pass. Root-caused live: burned 3
  // real automated attempts on system-report.js's LESSONS-LEARNED comment task before a
  // human caught it. See detectContradictoryLiteralAcceptance's own header.
  const contradiction = detectContradictoryLiteralAcceptance(task);
  if (contradiction) {
    return {
      succeeded: true,
      blocked: true,
      blockedReason: `task's own literal instructions are self-contradictory: ${contradiction.reason}`,
      needsClarification: {
        reason: 'contradictory-literal-acceptance',
        openQuestions: [`${contradiction.reason} Please either drop the exact-phrase check, or rewrite the mandated literal text so "${contradiction.requiredPhrase}" appears unbroken on one line.`],
      },
    };
  }

  // Stale-decompose-premise gate (2026-09-15, brain-dump bd-1789433484305, "pipeline
  // hardening 3/5"): a sub-task filed by an internal decompose can cite a specific line
  // in a file that's since been restructured by a LATER, independent decompose -- the
  // cited site cannot possibly still be there. Root-caused live: burned a real draft
  // attempt on a local-draft.js sub-task citing line 2178 against a file decompose #226
  // had already shrunk to 1327 lines. See detectStaleDecomposePremise's own header for
  // what this does and (importantly) does not catch.
  // Gates on .stale, not just truthiness: the check can also return { stale: false,
  // suppressions: [...] } when every dismissal is recorded but nothing blocking remains
  // (e.g. a file the task's whole point is to create).
  // Context extraction: which files this sub-task and its siblings create, so the
  // staleness check can distinguish "expected to be created" from "truly missing".
  const decomposeCtx = task?.promptContext?.decomposedFrom;
  // filesToCreate (apply-adhoc-diff.js): paths the piece itself says it creates, and paths its siblings create.
  const ownFilesToCreate = Array.isArray(task?.promptContext?.filesToCreate) ? task.promptContext.filesToCreate : [];
  const siblingFilesToCreate = [];
  for (const sib of decomposeCtx?.pieces || []) {
    if (Array.isArray(sib?.filesToCreate)) siblingFilesToCreate.push(...sib.filesToCreate);
  }
  const context = {
    createdFiles: new Set([...extractScopeFiles(task), ...ownFilesToCreate]),
    siblingCreatedFiles: new Set([...extractSiblingScopeFiles(decomposeCtx), ...siblingFilesToCreate, ...(Array.isArray(task?.promptContext?.siblingFilesToCreate) ? task.promptContext.siblingFilesToCreate : [])]),
  };
  const staleDecompose = detectStaleDecomposePremise(task, { repoRoot: getConfig().repoRoot, context });
  // 2026-12-23 (operator): a cited line past the end of an existing file no longer stops the task. It is reported to the draft instead: stalePremiseReport
  // on the task record, and the prompt of this pass. A missing file still blocks, with the stale-premise report added to the open question. Findings of both kinds: block.
  let stalePremiseText = '';
  delete task.stalePremiseReport;
  const staleFindings = (staleDecompose && Array.isArray(staleDecompose.findings)) ? staleDecompose.findings : [];
  const overshootOnly = staleFindings.length > 0 && staleFindings.every((f) => f.kind === 'line-overshoot');
  if (staleDecompose && staleDecompose.stale && overshootOnly) {
    stalePremiseText = staleFindings.map((f) => `${f.relPath}: line ${f.citedLine} is past the end (${f.realLineCount} lines); the line moved, look for the code by name`).join('\n');
    task.stalePremiseReport = { at: new Date().toISOString(), text: stalePremiseText };
  } else if (staleDecompose && staleDecompose.stale) {
    const missingPaths = staleFindings.filter((f) => f.kind === 'missing-file').map((f) => f.relPath);
    let reportText = '';
    try {
      reportText = buildStalePremiseReport({ citedPaths: missingPaths, ...stalePremiseHelpers(getConfig().repoRoot) }).text;
    } catch (e) {
      reportText = `stale-premise report unavailable: ${e.message}`;
    }
    return {
      succeeded: true,
      blocked: true,
      blockedReason: `sub-task premise may be stale: ${staleDecompose.reason}`,
      needsClarification: {
        reason: 'stale-decompose-premise',
        openQuestions: [`${staleDecompose.reason} Please confirm the real current location of what this sub-task is meant to change, or re-scope it.${reportText ? `\n${reportText}` : ''}`],
      },
    };
  }

  // Scope-complexity gate (pre-plan, before the first model call): a task that is
  // structurally too broad for one tier-3 pass (anchor app.py + 3+ endpoint paths or
  // subsystems -- see scopeComplexityGate's own header) is decomposed up front instead of
  // burning the full LOCAL_AGENTIC_WRITE_MAX_TURNS budget on read-only orientation and only
  // landing in the post-exhaustion backstop below. Default-on kill switch, mirroring
  // isEnabled(): opt out by setting the env var in the check below to the string 'false'.
  // Shape (task-shape.js): classified once per pass, before any decompose decision, and recorded on the task as task.shape = { class, reasons }.
  stampTaskShape(task);
  const carry = isCarryRun(task);
  if (process.env.AGENT_MANAGER_SCOPE_GATE !== 'false' && !carry) {
    const gateVerdict = scopeComplexityGate(task);
    const decision = preliminaryDecomposeDecision(task, gateVerdict);
    if (decision.suppressedDetail) appendHistoryEvent(task, 'advisory', decision.suppressedDetail);
    const gate = decision.decompose ? gateVerdict : null;
    if (gate && gate.shouldDecompose) {
      const split = await runDecomposePassIfAvailable(task, {
        mode: 'preliminary',
        priorAttemptBlock: decision.priorAttemptBlock,
      });
      // >= 2 subTasks -> this is a real decompose, return the same shape the post-exhaustion
      // backstop uses. A null split or a 0/1-subTask split means the split wasn't usable, so
      // we deliberately fall through to the normal tier-3 path rather than misrouting.
      if (split && split.subTasks && split.subTasks.length >= 2) {
        task.adhocResolution = 'decompose';
        task.subTaskProposals = split.subTasks;
        task.implementResponse = `Scope-complexity gate: this task spans ${split.subTasks.length} independent pieces, so it was decomposed before any implementation attempt.\n\n${formatSubTaskProposalsForReview(split.subTasks)}`;
        return { succeeded: true, blocked: false, resolution: 'decompose' };
      }
    }
  }

  // A retry that already has its own prior attempt's verified findings fed forward (see
  // priorAttemptAnalysisBlock) gets a much shorter orientation window -- see
  // RETRY_ORIENT_TURN_LIMIT's own header for why.
  // The whole suite runs from run_bash only when the task's own words ask for it (taskAsksWholeSuite: a forbidding sentence wins).
  task.allowWholeSuite = require('./scoped-test-runner.js').taskAsksWholeSuite(task);
  const orientTurnLimit = priorAttemptAnalysisBlock(task) ? RETRY_ORIENT_TURN_LIMIT : ORIENT_TURN_LIMIT;
  const uncapped = carry || isUncappedRun();
  // A done/ requeue's captured prior work gets one sentence saying so (requeue-prior-work-note.js). Only for records that carry a requeueReason.
  const requeueNote = task.requeueReason ? requeuePriorWorkNote(task) : '';
  const prompt = withStalePremise(buildWriteAgenticPrompt(task, { orientTurnLimit, carry, uncapped }), stalePremiseText) + (requeueNote ? `\n\n${requeueNote}` : '');
  const started = Date.now();

  const doRun = runInWorktree || (async (worktreeDir, info) => {
    // A continuation's prior edits are normally APPLIED to this worktree (agentic-draft-common.js applyPartialDiff) and the requeue note says
    // so. When that failed, the note is wrong for this run: hand the model the diff as text and say the edits are NOT on disk.
    // The base prompt (buildWriteAgenticPrompt) is built before the worktree exists, so it carries the no-argument python note (python3). Here the
    // worktree is known: swap that exact note text for the one that names the worktree's own .venv python when it has one.
    const runPrompt = partialDiffFallbackPrompt(prompt, task, info).split(pythonTestCommandNote()).join(pythonTestCommandNote(worktreeDir)) + copyFailedVenvNote(info, getConfig().repoRoot);
    const usageSink = {};   // filled by the tool loop as it goes: see the catch below
    let resumedThisPass = false;
    // A loop that throws (timeout, connection error, a lane switched off) used to leave NO model_calls row, although the turns before the failure were
    // paid for: recordIfThrows records those turns and lets the error go on exactly as before.
    const firstResult = await recordIfThrows(runPlan({
      prompt: runPrompt,
      source: task.source,
      taskId: task.id,
      stage: 'agentic-write',
      featureId: task.featureSlug ?? null,
      allowWrite: true,
      // A task whose own text asks for the whole suite may run it through run_bash; every other builder gets the named-file refusal.
      allowWholeSuite: task.allowWholeSuite === true,
      usageSink,
      primaryRoot: worktreeDir,
      // Registered plugin/project repos, READ-ONLY (2026-10-16): cross-repo verification tasks need real path:line evidence from them; writes stay in worktreeDir.
      readOnlyRoots: resolveReadOnlySiblingRoots({ repoRoot: getConfig().repoRoot, worktreeDir, applyRepoRoot: getConfig().applyRepoRoot }),
      // On a cap-exhausted run, spend one more no-tools turn forcing a RESOLUTION line
      // so resolveAgenticDraft has something to route on instead of a hard block.
      forceSummaryOnCap: true,
      // Edit-by-turn-N forcing function: this tier's whole job is to produce a diff, and
      // it has repeatedly burned its entire budget on read-only orientation. If it hasn't
      // edited anything by orientTurnLimit turns, runPlanWithTools pushes one firm
      // "stop exploring, act now" message.
      orientTurnLimit,
      // maxTurns, repeatStop, nudgeToEditEarly (the "stop exploring, act now" push at orientTurnLimit) and leafMustEdit (a confirmed-atomic leaf's firmer
      // push: edit now or needs-human-decision) come from runLimits: an escalation carry has no turn cap and no nudges, only the repeat stop.
      ...runLimits(task, carry, uncapped),
    }), usageSink, (partial) => modelStatsSafe(recordModelCall, {
      taskId: task.id, stage: 'implement', model: localDraftModelLabel(),
      startedAt: new Date(started).toISOString(), latencyMs: Date.now() - started, source: task.source, result: partial,
    }));
    // Attach tool-session telemetry to the first pass result (HUB1288).
    firstResult.toolSessionTelemetry = buildToolSessionTelemetry({
      toolsEnabled: true,
      toolCallLog: firstResult.toolCallLog,
      toolClientInitialized: true,
    });
    modelStatsSafe(recordModelCall, {
      taskId: task.id, stage: 'implement', model: localDraftModelLabel(),
      startedAt: new Date(started).toISOString(), latencyMs: Date.now() - started,
      result: firstResult, source: task.source,
    });
    // In-pass resume: if the model tagged budget-exhausted prematurely (under 80% of
    // its turns used) and we haven't already resumed this pass, give it one more shot
    // with the remaining turns and a nudge to continue. At most one resume per pass;
    // if the model tags it again, the pass ends normally.
    let result = firstResult;
    if (!uncapped && !resumedThisPass && isPrematureBudgetExhausted(firstResult, LOCAL_AGENTIC_WRITE_MAX_TURNS)) {
      resumedThisPass = true;
      const turnsUsed = Number(firstResult.turnsUsed) || 0;
      const turnsLeft = Math.max(1, LOCAL_AGENTIC_WRITE_MAX_TURNS - turnsUsed);
      const resumePrompt = buildResumePrompt(runPrompt, turnsLeft, carryOverBlock(worktreeDir));
      const resumeUsageSink = {};
      const resumed = await recordIfThrows(runPlan({
        prompt: resumePrompt,
        maxTurns: turnsLeft,
        source: task.source,
        taskId: task.id,
        stage: 'agentic-write',
        featureId: task.featureSlug ?? null,
        allowWrite: true,
        allowWholeSuite: task.allowWholeSuite === true,
        usageSink: resumeUsageSink,
        primaryRoot: worktreeDir,
        readOnlyRoots: resolveReadOnlySiblingRoots({ repoRoot: getConfig().repoRoot, worktreeDir, applyRepoRoot: getConfig().applyRepoRoot }),
        forceSummaryOnCap: true,
        nudgeToEditEarly: true,
        orientTurnLimit,
        leafMustEdit: leafDecomposeLocked(task),
      }), resumeUsageSink, (partial) => modelStatsSafe(recordModelCall, {
        taskId: task.id, stage: 'implement', model: localDraftModelLabel(),
        startedAt: new Date(started).toISOString(), latencyMs: Date.now() - started, source: task.source, result: partial,
      }));
      modelStatsSafe(recordModelCall, {
        taskId: task.id, stage: 'implement', model: localDraftModelLabel(),
        startedAt: new Date(started).toISOString(), latencyMs: Date.now() - started,
        result: resumed, source: task.source,
      });
      // Merge: total turns used across both calls, combined tool call log, combined telemetry.
      const resumedTurnsUsed = Number(resumed.turnsUsed) || 0;
      const mergedToolCallLog = [...(firstResult.toolCallLog || []), ...(resumed.toolCallLog || [])];
      result = {
        ...resumed,
        turnsUsed: turnsUsed + resumedTurnsUsed,
        toolCallLog: mergedToolCallLog,
        toolSessionTelemetry: buildToolSessionTelemetry({
          toolsEnabled: true,
          toolCallLog: mergedToolCallLog,
          toolClientInitialized: true,
        }),
      };
    }
    // Ask-back (step 2 of 3): a build pass that parked on a how-to question is asked once more to choose, in this same worktree, before it goes to a human.
    // Only a build choice askBackAllowed accepts, and only once per task (the history line is the record). Any other outcome keeps the first result.
    const askBackLine = 'adhoc: the build pass asked how to build it -- asked once more to choose';
    const askBackDone = Array.isArray(task.history) && task.history.some((e) => JSON.stringify(e).includes(askBackLine));
    const firstText = String(result.response || result.text || '');
    const firstRead = readResolution(firstText);
    if (!askBackDone && firstRead && firstRead.verdict === 'needs-human-decision') {
      const blockerMatch = /BLOCKER-TYPE:\s*([a-z-]+)/i.exec(firstText);
      const firstBlocker = blockerMatch ? blockerMatch[1].toLowerCase() : undefined;
      const question = firstRead.tail.trim().slice(0, 600);
      if (!askBackAllowed(question, firstBlocker)) {
        appendHistoryEvent(task, 'implement-started', `adhoc: ask-back skipped -- ${firstBlocker && firstBlocker !== 'design-question' ? `blocker ${firstBlocker}` : 'not a how-to question'}`);
      } else {
        appendHistoryEvent(task, 'implement-started', askBackLine);
        const askSink = {};
        let asked = null;
        try {
          asked = await recordIfThrows(runPlan({
            prompt: `${runPrompt}\n\n${buildChoiceNote(question)}`,
            ...runLimits(task, carry, uncapped),
            source: task.source,
            taskId: task.id,
            stage: 'agentic-write',
            featureId: task.featureSlug ?? null,
            allowWrite: true,
            allowWholeSuite: task.allowWholeSuite === true,
            usageSink: askSink,
            primaryRoot: worktreeDir,
            readOnlyRoots: resolveReadOnlySiblingRoots({ repoRoot: getConfig().repoRoot, worktreeDir, applyRepoRoot: getConfig().applyRepoRoot }),
            forceSummaryOnCap: true,
            orientTurnLimit,
          }), askSink, (partial) => modelStatsSafe(recordModelCall, {
            taskId: task.id, stage: 'implement', model: localDraftModelLabel(),
            startedAt: new Date(started).toISOString(), latencyMs: Date.now() - started, source: task.source, result: partial,
          }));
        } catch (e) { if (isForgePause(e)) throw e; asked = null; }
        const askedText = asked ? String(asked.response || asked.text || '') : '';
        // implemented is used; a second needs-human-decision parks with the second question (it flows on to resolveNeedsHuman); anything else keeps the first result.
        const askedRead = readResolution(askedText);
        if (askedRead && (askedRead.verdict === 'implemented' || askedRead.verdict === 'needs-human-decision')) {
          result = {
            ...asked,
            turnsUsed: (Number(result.turnsUsed) || 0) + (Number(asked.turnsUsed) || 0),
            toolCallLog: [...(result.toolCallLog || []), ...(asked.toolCallLog || [])],
          };
        }
      }
    }
    // One more pass for a runnable could-not-check, or a last edit after the last run (checkFollowUpNote). Only with turns left in a capped run; a pass
    // that fails or answers nothing usable keeps the result already made, so review stays the backstop.
    const leadCheck = checkKnownLeads(task, worktreeDir);
    const leadNote = leadCheck && Array.isArray(leadCheck.matches) && leadCheck.matches.length ? knownLeadFollowUpNote(task) : '';
    const followNote = [checkFollowUpNote(task, result), leadNote].filter(Boolean).join('\n');
    // The first answer and its Acceptance block are kept on the task record (task.followUp, set only when a follow-up runs). result itself is unchanged here.
    const firstAnswerText = String(result.response || result.text || result.summary || '');
    const firstAcceptance = (/Acceptance:[\s\S]*/i.exec(firstAnswerText) || [''])[0];
    // An uncapped run (claude-*) gets the same pass with no turn cap and the repeat stop: runLimits(task, carry, true). A capped run keeps its turns-left budget.
    const followLeft = uncapped ? Infinity : LOCAL_AGENTIC_WRITE_MAX_TURNS - (Number(result.turnsUsed) || 0);
    const followLimits = uncapped ? runLimits(task, carry, true) : { maxTurns: followLeft, leafMustEdit: leafDecomposeLocked(task) };
    if (followNote && followLeft > 0) {
      const followSink = {};
      const followCarry = carryOverBlock(worktreeDir);
      const followPrompt = followCarry ? `${runPrompt}\n\n${followCarry}\n\n${followNote}` : `${runPrompt}\n\n${followNote}`;
      task.followUp = { firstAnswer: { acceptance: firstAcceptance, response: firstAnswerText }, triggerLines: followNote, outcome: null };
      let followed = null;
      try {
        followed = await recordIfThrows(runPlan({
          prompt: followPrompt,
          ...followLimits,
          source: task.source,
          taskId: task.id,
          stage: 'agentic-write',
          featureId: task.featureSlug ?? null,
          allowWrite: true,
          allowWholeSuite: task.allowWholeSuite === true,
          usageSink: followSink,
          primaryRoot: worktreeDir,
          readOnlyRoots: resolveReadOnlySiblingRoots({ repoRoot: getConfig().repoRoot, worktreeDir, applyRepoRoot: getConfig().applyRepoRoot }),
          forceSummaryOnCap: true,
          orientTurnLimit,
        }), followSink, (partial) => modelStatsSafe(recordModelCall, {
          taskId: task.id, stage: 'implement', model: localDraftModelLabel(),
          startedAt: new Date(started).toISOString(), latencyMs: Date.now() - started, source: task.source, result: partial,
        }));
      } catch (e) { if (isForgePause(e)) throw e; followed = null; task.followUp.error = String((e && e.message) || e).slice(0, 300); }
      const followedRead = followed ? readResolution(String(followed.response || followed.text || '')) : null;
      if (followedRead && followedRead.verdict === 'implemented') {
        task.followUp.outcome = 'replaced';
        appendHistoryEvent(task, 'implement-started', `adhoc: one more pass before review for ${followNote.split('\n')[0].slice(0, 160)}`);
        result = {
          ...followed,
          turnsUsed: (Number(result.turnsUsed) || 0) + (Number(followed.turnsUsed) || 0),
          toolCallLog: [...(result.toolCallLog || []), ...(followed.toolCallLog || [])],
        };
      }
    }
    // Every follow-up outcome gets a history line, so a failed or discarded follow-up leaves a trace. 'replaced' is set above; the rest are decided here.
    if (task.followUp) {
      if (!task.followUp.outcome) task.followUp.outcome = task.followUp.error ? 'failed' : 'kept-first';
      appendHistoryEvent(task, 'implement-started', `adhoc: follow-up pass ${task.followUp.outcome}`);
    }
    const finalRead = readResolution(String(result.response || result.text || result.summary || ''));
    if (finalRead && finalRead.verdict === 'implemented') {
      const finalCheck = checkKnownLeads(task, worktreeDir);
      if (finalCheck) {
        task.knownLeadCheck = finalCheck;
        result = { ...result, response: String(result.response || result.text || '') + '\n' + knownLeadResultLine(finalCheck) };
      }
    }
    task.implementTurns = implementTurnsOf(result, uncapped ? null : LOCAL_AGENTIC_WRITE_MAX_TURNS);
    return result;
  });

  try {
    const verdict = await runAgenticDraftInWorktree(task, {
      runInWorktree: doRun,
      maxTurns: LOCAL_AGENTIC_WRITE_MAX_TURNS,
      modelLabel: localDraftModelLabel(),
    });
    // Ensure telemetry is on the verdict (doRun attaches it, but be defensive).
    if (!verdict.toolSessionTelemetry) {
      verdict.toolSessionTelemetry = buildToolSessionTelemetry({
        toolsEnabled: true,
        toolCallLog: verdict.toolCallLog || [],
        toolClientInitialized: true,
      });
    }
    // Worker-infra-fault (HUB1288 3/3): a tool pass with no results is the worker's fault, not the task's -- tag it and keep it off the retry budget.
    const { classifySession } = require('./infra-fault-detector.js');
    const { tagWorkerInfraFault } = require('./tool-loop-audit.js');
    tagWorkerInfraFault(verdict, classifySession);
    const giveUp = await runGiveUpSplit(task, verdict);
    if (giveUp) return giveUp;
    return verdict;
  } catch (e) {
    if (isForgePause(e)) throw e;   // the Forge family holds the GPU: pause the whole draft (local-draft.js, local-worker.sh) -- never turn it into a failed attempt
    return { succeeded: false, reason: `local write-agentic draft failed: ${e.message}`, toolSessionTelemetry: {
      toolsEnabled: true,
      toolClientInitialized: false,
      toolCallCount: 0,
      toolResultCount: 0,
      toolFailureReason: 'tool-client-failed',
    } };
  }
}

function modelStatsSafe(fn, args) {
  try { fn(args); } catch { /* telemetry must never break a draft */ }
}

// Check whether a runPlan result indicates a premature budget-exhausted tag: the model
// wrote BLOCKER-TYPE: budget-exhausted but used fewer than PREMATURE_BUDGET_EXHAUSTED_FRACTION
// of its maxTurns. The tag is read from the result's response text (the field runPlanWithTools
// returns), falling back to text or summary if response isn't present.
function isPrematureBudgetExhausted(result, maxTurns) {
  if (!result || typeof maxTurns !== 'number' || maxTurns <= 0) return false;
  const text = String(result.response || result.text || result.summary || '');
  if (!/BLOCKER-TYPE:\s*budget-exhausted/.test(text)) return false;
  const turnsUsed = Number(result.turnsUsed) || 0;
  return turnsUsed < PREMATURE_BUDGET_EXHAUSTED_FRACTION * maxTurns;
}

// A finished draft whose Acceptance block says `-- could not check --` for something the sandbox could run, or whose last edit came after its last run,
// gets one more pass before review (owner 2026-12-15, first-pass stage 1: 12 of 40 rejected code drafts had a could-not-check line against 18 of 395 approved;
// in 4 cases the draft claimed passing tests that the review's own run showed failing). Pure: result -> the note for that pass, or ''.
const SANDBOX_LIMIT_RE = /\b(network|internet|offline|online|root|sudo|another machine|other machine|remote|browser|gpu|credentials?|secrets?|api[ -]?keys?|tokens?|live|production|server|service|dashboard|owner|human|person|phone)\b/i;
const NOT_RUN_RE = /--\s*could not check\s*--|could not check|not run|not checked|unverified/i;
function couldNotCheckLines(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!NOT_RUN_RE.test(line)) continue;
    if (!/^\s*(?:[-*]|\d+[.)])\s+/.test(line)) continue;
    const marker = NOT_RUN_RE.exec(line);
    const reason = marker ? line.slice(marker.index + marker[0].length) : '';
    if (SANDBOX_LIMIT_RE.test(reason)) continue;
    out.push(line.trim());
  }
  return out;
}
function editedAfterLastRun(toolCallLog) {
  let lastRun = -1; let lastEdit = -1;
  (Array.isArray(toolCallLog) ? toolCallLog : []).forEach((c, i) => {
    if (!c || !c.tool) return;
    if (c.tool === 'run_bash') lastRun = i;
    else if (c.tool === 'edit_file' || c.tool === 'write_file') lastEdit = i;
  });
  return lastEdit > -1 && lastEdit > lastRun;
}
// Shared by the follow-up note and the implement prompt: how to check a fails-before Acceptance line without any git write.
function failsBeforeInstruction() {
  return 'For an Acceptance line that says the test must fail before the change (fails-before): copy each old file with `git show HEAD:<path>` into a new, empty temp folder (for a new module, copy the tree without that module into it), and run the test there. Use a generated folder name, never an absolute path.';
}
// The follow-up is a fresh run in the same worktree, so the uncommitted changes it sees were made by this task's own first pass. Say so, or the
// summary is written as if those edits were already there and omits them.
const WHOLE_DIFF_NOTE = 'The uncommitted changes in this worktree are this task\'s own work from the first pass; keep them. The final RESOLUTION and summary must describe the whole `git diff HEAD` plus new files, not only this pass.';
function checkFollowUpNote(task, result) {
  if (!task || !Array.isArray(task.acceptanceCriteria) || !task.acceptanceCriteria.length) return '';
  const text = String((result && (result.response || result.text || result.summary)) || '');
  const textRead = readResolution(text);
  if (!textRead || textRead.verdict !== 'implemented') return '';
  const lines = couldNotCheckLines(text);
  const stale = editedAfterLastRun(result && result.toolCallLog);
  // Acceptance bullets the draft itself marked FAIL / PARTIAL / NOT MET / UNMET,
  // or that say the asked thing was not written / added / done. Skips the
  // missing-acceptance-block sentinel so a draft with no Acceptance header still
  // returns '' (no follow-up).
  const failures = findAcceptanceFailures(text).filter((h) => h.marker !== MISSING_ACCEPTANCE_MARKER);
  if (!lines.length && !stale && !failures.length) return '';
  const parts = [];
  if (lines.length) {
    parts.push(`Your Acceptance block says could not check for ${lines.length} line(s) that this sandbox can run:\n${lines.map((l) => `- ${l}`).join('\n')}\nRun those checks now with run_bash and report the real result.`);
  }
  if (failures.length) {
    parts.push(`Your Acceptance block reports ${failures.length} line(s) as not met:\n${failures.map((h) => `- ${h.line}`).join('\n')}\nFor each line, either: (a) do the missing work and run the check again, reporting the real result; or (b) if the criterion cannot be true as written (e.g. a grep that matches the module's own test, an untracked file git diff does not list, a failure that is also on a clean copy of HEAD), keep the line as it is and add the command output that shows it. Do not rewrite a FAIL line as PASS.`);
  }
  if (stale) {
    parts.push('Your last edit came after your last command: run the checks again now, on the final files, and report the real result of that run.');
  }
  parts.push(WHOLE_DIFF_NOTE);
  parts.push(failsBeforeInstruction());
  parts.push('Then finish with the same RESOLUTION line, the summary and the corrected Acceptance block.');
  return parts.filter(Boolean).join('\n');
}

// Build the prompt for a resume call: original prompt plus a short nudge telling the
// model how many turns remain and asking it to continue. The turnsLeft count is the
// integer number of turns the model gets to finish (maxTurns - turnsUsed from the prior
// call).
//
// 2026-10-14 (bd-1795877877060 prompt drift): small local models drift when the resume
// prompt includes the model's own prior output as the base -- the model re-paraphrases
// its own words, compounding errors each pass. Reconstruct from the stored original
// task (`prompt`) plus the turn-budget nudge only; drop the `priorOutput` parameter and
// stop appending the prior output block. The model already has that context in its
// conversation history from the prior call, so re-sending it adds drift risk with no
// informational gain.
// Hard cap on a diff's text in a prompt. Shared by partialDiffFallbackPrompt and carryOverBlock so the number lives in one place.
const CARRY_DIFF_CAP = 6000;
const CARRY_SENTENCE = 'the edits of the previous pass are already in the working tree, do not make them again';

// Cuts a diff to the prompt cap. shortened is true only when text was actually cut.
function capDiffForPrompt(text) {
  const s = String(text || '');
  return s.length > CARRY_DIFF_CAP ? { text: s.slice(0, CARRY_DIFF_CAP), shortened: true } : { text: s, shortened: false };
}

// Runs a read-only git command in the worktree. Some git commands exit 1 to mean "there are differences", so okStatuses lists the codes to accept.
function carryGitOut(worktreeDir, args, okStatuses = [0]) {
  try {
    const call = require('./lib/draft-git.js').draftGitCall(args, worktreeDir);
    return execFileSync('git', call.args, { cwd: worktreeDir, env: call.env, encoding: 'utf8', timeout: 20000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    if (e && okStatuses.includes(e.status)) return String(e.stdout || '');
    throw e;
  }
}

// Block telling a later pass (follow or resume) what the earlier pass already changed in this worktree. Returns '' when nothing changed.
// Read-only: no index write, so no git add. Diff is against HEAD (the base the draft branch starts from), untracked files included.
function carryOverBlock(worktreeDir) {
  if (!worktreeDir) return '';
  let files;
  let diffText;
  try {
    const tracked = carryGitOut(worktreeDir, ['diff', '--name-only', 'HEAD']).split('\n').filter(Boolean);
    const untracked = carryGitOut(worktreeDir, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
    files = [...new Set([...tracked, ...untracked])];
    if (files.length === 0) return '';
    const parts = [carryGitOut(worktreeDir, ['diff', 'HEAD'])];
    for (const f of untracked) parts.push(carryGitOut(worktreeDir, ['diff', '--no-index', '--', '/dev/null', f], [0, 1]));
    diffText = parts.join('');
  } catch {
    return [
      'Note: ' + CARRY_SENTENCE + '. Do not apply or add a patch or an edit again.',
      'the diff could not be read, so the changed files are not listed here; inspect the worktree before editing.',
    ].join('\n');
  }
  const capped = capDiffForPrompt(diffText);
  const note = capped.shortened ? ` (the diff was shortened to ${CARRY_DIFF_CAP} characters)` : '';
  return [
    'Note: ' + CARRY_SENTENCE + '. If the request carries a patch or names an edit, it is already applied: do not apply or add it again.',
    'Changed files:',
    ...files.map((f) => `- ${f}`),
    `Current diff against the base${note}:`,
    '```diff',
    capped.text.replace(/\s+$/, ''),
    '```',
  ].join('\n');
}

// Build the prompt for a resume call: the prompt, an optional carry-over block (carryOverBlock), then the turns-left nudge.
// Each resume is a new runPlan call with no shared history, so the block is what tells the model the earlier edits are on disk.
function buildResumePrompt(prompt, turnsLeft, carry = '') {
  const nudge = `You have ${turnsLeft} turns left; continue with your next steps and finish the task`;
  return carry ? `${prompt}\n\n${carry}\n\n${nudge}` : `${prompt}\n\n${nudge}`;
}

module.exports = {
  priorOrientationBlock,
  draftAdhocViaLocalAgenticWrite, isEnabled, buildWriteAgenticPrompt, LOCAL_AGENTIC_WRITE_MAX_TURNS, PREMATURE_BUDGET_EXHAUSTED_FRACTION, budgetBlockEnabled, buildTimeBudgetLine,
  couldNotCheckLines, editedAfterLastRun, checkFollowUpNote,
  isLeafTask, leafDecomposeLocked, priorAttemptAnalysisBlock, acceptanceCriteriaBlock, runGiveUpSplit, MAX_AUTO_DECOMPOSE,
  detectExternalDependency, classifyExternalDependency, externalDependencyAdvisory, scopeComplexityGate, EXTERNAL_DEP_MARKERS, partialDiffFallbackPrompt,
  isDocContentMention, taskDeclaresFilesToCreate, isResultHandlingMention,
  isPrematureBudgetExhausted, buildResumePrompt, carryOverBlock, capDiffForPrompt, CARRY_SENTENCE, CARRY_DIFF_CAP, isCarryRun, isUncappedRun, runLimits, implementTurnsOf, CARRY_REPEAT_STOP,
};
