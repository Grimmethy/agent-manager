'use strict';

// Provider-agnostic helpers for an agentic implement pass (isolated git worktree,
// RESOLUTION: sentinel parsing, decompose / needs-human-decision handling, diff capture).
// Extracted 2026-09-01 from the (now-deleted) Claude-only adhoc-agentic-draft.js so the
// local write-agentic tier (local-agentic-write-draft.js) and any future agentic drafter
// share ONE copy -- the drafting model is the only thing that differs, none of this is
// Claude-specific. Runs against an ISOLATED `git worktree`, never the shared apply-target
// tree: only the resulting `git diff` needs to survive past the call (see
// docs/pipeline-incident-2026-07-19.md for what editing the live tree causes).

const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { getConfig } = require('./config.js');
const { exactPatchOf, applyExactPatch } = require('./lib/exact-patch.js');
const { detectDefaultBranch } = require('./git-runner.js');
const { resolveGroundingRef } = require('./stacked-grounding.js');
const { copyNodeModules, copyPythonVenv } = require('./lib/draft-sandbox.js');
const { normalizeDiffOutput } = require('./group-b-worktree-diff.js');
const { stageDraftChanges } = require('./lib/draft-side-effects.js');
const { captureWorktreeDiff } = require('./lib/git-diff-capture.js');
const { appendHistoryEvent } = require('./task-history.js');
const { adhocDiffSubstanceProblem, adhocNoChangesClaimProblem } = require('./adhoc-diff-sanity.js');
const { checkLeftoverReferences, makeGrepBase } = require('./lib/leftover-references.js');
const { writeSideFindingInbox } = require('./side-finding.js');
const { validPrerequisiteHubs } = require('./hub-prerequisites.js');
const { validProposalFiles } = require('./proposal-files.js');
const { listProjects } = require('./chat-projects.js');
const { assertOwnsPlan } = require('./adhoc-root-check.js');
const { priorFeedbackBlock } = require('./lib/prior-feedback-block.js');
const { hasDecomposeContext } = require('./lib/decompose-context.js');
const { foldDraftSplit, isVerificationOnlyPiece } = require('./lib/tests-only-fold.js');
const { logPipelineEvent } = require('./pipeline-history.js');

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
const { gitTimeoutMs } = require('./lib/git-timeout.js');
const GIT_TIMEOUT_MS = gitTimeoutMs();   // AGENT_MANAGER_GIT_TIMEOUT_MS overrides the 60 s default

// Same pattern as src/lib/draft-context.js:332
const BUILD_CHOICE_RE = /`[^`]+`|\boption\s+[0-9]*[A-Z0-9]\b|\b[\w-]+\.(?:js|jsx|ts|py|sh|json|html|css|md)\b/i;

// Returns true when the question is a build choice (matches BUILD_CHOICE_RE) and we
// should ask the model to choose rather than escalating to a human. Only allowed when
// blockerType is 'design-question' or absent, and no stop pattern matches.
function askBackAllowed(question, blockerType) {
  if (blockerType && blockerType !== 'design-question') {
    return false;
  }
  if (!BUILD_CHOICE_RE.test(question)) {
    return false;
  }
  const stopPatterns = [
    /money|cost/i,
    /delet.*data|remov.*data/i,
    /outsid.*system|extern.*servic/i,
    /product.*behaviou/i,
    /weaken.*check/i,
    /chang.*exist.*test/i,
    /miss.*prerequisit/i,
  ];
  for (const pattern of stopPatterns) {
    if (pattern.test(question)) {
      return false;
    }
  }
  return true;
}

// Builds a note to send back to the model when a build choice is detected. Quotes the
// question and gives instructions to choose, including the stop list.
function buildChoiceNote(question) {
  const quoted = `"${question}"`;
  const instructions = 'You are building this task. Choose one option and proceed. Do not ask a human for a design decision.';
  const stopList = [
    'Do not ask about: money or cost',
    'Do not ask about: deleting or removing data',
    'Do not ask about: outside system or external service',
    'Do not ask about: product behaviour',
    'Do not ask about: weakening a check',
    'Do not ask about: changing an existing test',
    'Do not ask about: missing prerequisite',
  ].join('\n');
  return `${quoted}\n\n${instructions}\n\nStop patterns:\n${stopList}`;
}

const { healAfterGitError, describeHeal } = require('./lib/git-empty-files.js');
const { registerDraftWorktree, draftGitCall } = require('./lib/draft-git.js');
function runGit(args, cwd) {
  const call = draftGitCall(args, cwd, GIT_ENV);
  return execFileSync('git', call.args, { cwd, encoding: 'utf8', env: call.env, timeout: GIT_TIMEOUT_MS });
}

// Renders the prior-review-rejection block for an implement prompt, if any.
function priorRejectionBlock(task) {
  return priorFeedbackBlock(task, 'implement');
}

// Renders the grounded-only retry block: lists the repo-relative files an implement pass
// must ground its edits in. Absolute entries are dropped, since only repo-relative paths
// are meaningful inside the isolated worktree. Returns '' when no usable entries remain.
function groundedOnlyBlock(paths) {
  const entries = (Array.isArray(paths) ? paths : [])
    .filter((p) => typeof p === 'string' && p && !path.isAbsolute(p));
  if (entries.length === 0) return '';
  return [
    'GROUNDED-ONLY -- edit only these repo-relative files; do not use absolute paths:',
    ...entries.map((p) => `  - ${p}`),
    '',
  ].join('\n');
}

// The RESOLUTION verbs an agentic implement pass may end with. `implemented` +
// `no-changes-needed` produce a reviewable outcome; `decompose` yields a sub-task list;
// `needs-human-decision` routes straight to queue/needs-clarification/.
const RESOLUTION_RE = /RESOLUTION:\s*(implemented|no-changes-needed|decompose|needs-human-decision)\b/i;

// A verdict line: RESOLUTION: <verb> at the start of a line, after optional blanks and
// markdown marks (** _ ` >). A verdict quoted mid-sentence never matches this.
const ANCHORED_RESOLUTION_RE = /^[\s>*_`]*RESOLUTION:\s*(implemented|no-changes-needed|decompose|needs-human-decision)\b/i;

// Reads the verdict from a finished pass's closing text. The last anchored verdict line
// wins. With none, falls back to RESOLUTION_RE over the whole answer. Returns null when no
// verdict is found, else { verdict, index, verdictLines, note, tail }: index is the chosen
// line, verdictLines counts anchored verdict lines, note is the earlier distinct verdict
// line when two differ, and tail is the text after the chosen line.
function readResolution(answer) {
  if (typeof answer !== 'string' || !answer) return null;
  const lines = answer.split('\n');
  const hits = [];
  lines.forEach((line, i) => {
    const m = ANCHORED_RESOLUTION_RE.exec(line);
    if (m) hits.push({ i, verdict: m[1].toLowerCase(), line });
  });
  if (hits.length) {
    const last = hits[hits.length - 1];
    const distinct = hits.find((h) => h.verdict !== last.verdict);
    return {
      verdict: last.verdict,
      index: last.i,
      verdictLines: hits.length,
      note: distinct ? distinct.line.trim() : null,
      tail: lines.slice(last.i + 1).join('\n'),
    };
  }
  const m = RESOLUTION_RE.exec(answer);
  if (!m) return null;
  const index = answer.slice(0, m.index).split('\n').length - 1;
  return {
    verdict: m[1].toLowerCase(),
    index,
    verdictLines: 0,
    note: null,
    tail: lines.slice(index + 1).join('\n'),
  };
}

// Self-declared-partial-scope gate (2026-09-09) -- root-caused live: adhoc-brain-dump-
// bd-1788769575997-orphaned-claim-recovery-cost-... closed RESOLUTION: implemented (and
// its originating brain-dump entry got marked fully resolved) while its own plan text
// said, in plain language, "The pipeline-side check is a follow-up that requires the
// pipeline source (not in the files provided here)... Do not attempt it here. File it as
// a follow-up task referencing this one." The actual fix (the whole point of the finding)
// was never built, and the promised follow-up was never filed -- confirmed live, nothing
// in the queue references this task. Grimmethy: "Fast path fix is a ghost fix. It doesn't
// solve the problem of these bugs reproducing... I'd like to see it auto-file a follow
// up." Per the Ghost in the Machine concept: this is a deterministic, phrase-based
// detector on the model's OWN admission text, not an LLM judgment call re-asking "did you
// really finish?" -- each phrase below is drawn from that real incident's own language.
// Deliberately narrow (not a bare "follow-up" match, which appears harmlessly all the
// time, e.g. "as a follow-up step, I also verified X") -- precision-first, same
// discipline as reverts-a-prior-fix's AC-\d+ marker gate (fact-checker.js).
const SELF_DECLARED_PARTIAL_SCOPE_RE = /\b(?:file(?:d)? (?:it |this )?as a follow-?up task|is a follow-?up (?:that|task)|out of scope for this (?:plan|pass|task)|do not attempt (?:it |this )?here|not (?:present |included )?in the files provided)\b/i;
const PARTIAL_SCOPE_EXCERPT_WINDOW = 200; // chars of context on each side of the match

// Does NOT change the task's own outcome -- the partial work (e.g. a real flag/test) is
// often genuinely worth landing; the gap this closes is the promised follow-up silently
// never getting filed, not the partial work itself being wrong. Reuses side-finding.js's
// already-built, already-tested filing+dedup pipeline end-to-end (the same infra Incident
// Amplification already reuses) -- zero new filing/dedup logic needed: a repeated
// admission of the same deferred work consolidates via that pipeline's own Jaccard/
// shared-phrase dedup instead of spamming duplicate entries.
function fileSelfDeclaredPartialScopeFollowUp(task, summary) {
  // Checked against BOTH the plan and implement text -- root-caused live: the real
  // incident's own admission ("The pipeline-side check is a follow-up that requires the
  // pipeline source... Do not attempt it here") was in task.planResponse (the PLAN pass's
  // own output, already set on `task` by local-draft.js before implement runs), not the
  // implement summary this function otherwise only ever sees. A different incident could
  // just as easily have the admission surface mid-implementation instead, so both are
  // checked, plan first (matches the one real case seen so far).
  const haystacks = [task && task.planResponse, summary].filter((s) => typeof s === 'string' && s);
  let text = null;
  let match = null;
  for (const h of haystacks) {
    const m = SELF_DECLARED_PARTIAL_SCOPE_RE.exec(h);
    if (m) { text = h; match = m; break; }
  }
  if (!match) return;
  const start = Math.max(0, match.index - PARTIAL_SCOPE_EXCERPT_WINDOW);
  const end = Math.min(text.length, match.index + match[0].length + PARTIAL_SCOPE_EXCERPT_WINDOW);
  const excerpt = text.slice(start, end).trim();
  try {
    const { pipelineDir } = getConfig();
    writeSideFindingInbox(
      { title: `Follow-up: ${task.title || task.id}`, body: excerpt },
      { source: 'self-declared-partial-scope', taskId: task.id, stage: 'implement', pipelineDir },
    );
  } catch (e) { /* best-effort, never break the real draft outcome over a filing failure */ }
}

// A multi-step adhoc task can exceed one agentic pass's turn budget even when the model
// knows exactly what to do. When it ends `RESOLUTION: needs-human-decision` but its own
// message says there is NO design question -- it just ran out of turns mid-implementation
// with real partial work in the worktree -- that is a request to re-run, not a human
// decision. Requeue it as a continuation (carrying the partial diff + the model's
// remaining-work list) up to this many times before finally escalating. Confirmed live
// 2026-09-02: all 6 plugin-marketplace subtasks stalled this exact way ("I ran out of
// turns... a fresh pass can complete it in a few edits from the state I left").
const MAX_AGENTIC_CONTINUATIONS = Number(process.env.AGENT_MANAGER_MAX_AGENTIC_CONTINUATIONS) || 2;
const RERUN_NOT_A_QUESTION_RE = /\bno (?:open |real |actual )?(?:design )?(?:question|decision)\b|\b(?:ran |run )out of turns\b|\bexhausted (?:my|its|the|this) turn(?: budget)?\b|\bre-?run (?:this|the|it|me)\b|\bfresh pass (?:can|could|will) (?:complete|finish)\b|\bwhat (?:did |does )not(?: yet)? land\b/i;

// 2026-10-28 (HUB0008-03): when the agentic pass's final text contains the piece's own
// stop instruction being followed (a sentence naming 'needs-clarification' or beginning
// 'STOP', or a line starting 'PREREQUISITE'), treat the block as a prerequisite stop:
// do not spend redraft retries, move the task to needs-clarification at once with
// blockedReason set to that sentence (trimmed to 600 chars), and add a history event
// 'prerequisite-stop' carrying it. The agentic implement pass had stopped on its own
// prerequisite check (e.g. "accounts hub (HUB0006) must be merged to master first")
// but the record only showed 'Agentic implement pass tagged BLOCKER-TYPE: infra-error'
// -- a generic infra-error line -- and was retried twice for nothing, then escalated
// with 'escalated to a human after exhausting redraft retries' (reject-retry-check.js)
// with no sign of the real reason. The BLOCKER-TYPE line is written by the local model
// (BLOCKER_TYPE_RE below: design-question | budget-exhausted | infra-error | missing-prerequisite).
//
// A sentence that merely mentions 'needs-clarification' inside quoted task text is NOT
// a stop -- strip quoted sections first to avoid false positives.
//
// Returns the detected sentence (trimmed to 600 chars) or null if no stop detected.
// Caller (resolveNeedsHuman) is responsible for the side effects: setting blockedStage,
// blockedReason, and appending the history event.
function detectPrerequisiteStop(text) {
  if (!text || typeof text !== 'string') return null;
  // BLOCKER-TYPE is authoritative: a tagged block is never a prerequisite stop.
  if (BLOCKER_TYPE_RE.test(text)) return null;

  const lines = text.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    // Descriptive list items (e.g. '- Renders a search input for needs-clarification...') are not stops.
    if (!trimmed || trimmed.startsWith('- ')) continue;

    // Strip quoted spans first so mentions inside quotes never count as a stop.
    const unquoted = trimmed.replace(/"[^"]*"/g, '').replace(/'[^']*'/g, '');

    // A line starting STOP or PREREQUISITE is a stop instruction.
    if (/^(?:STOP|PREREQUISITE)\b/i.test(unquoted)) {
      return trimmed.slice(0, 600);
    }

    // A line saying the task must/has to/should go, be sent, or be moved to needs-clarification.
    if (/\b(?:must|has to|should)\s+(?:go|be sent|be moved)\s+to\s+needs-clarification\b/i.test(unquoted)) {
      return trimmed.slice(0, 600);
    }
  }

  return null;
}

// The blocker a BLOCKER-TYPE: missing-prerequisite answer states: the text after the tag line, else the tag line itself (trimmed to 600 chars).
function statedBlocker(text) {
  const m = /BLOCKER-TYPE:\s*missing-prerequisite\b[^\n]*\n?([\s\S]*)/i.exec(text);
  const after = m ? String(m[1]).trim() : '';
  return (after || String(text).trim()).slice(0, 600);
}

// 2026-09-08, root-caused live (autodecomp-...-04-system-and-project-js): the model's own
// summary said plainly "not a design question -- a pass-budget overrun," but it neither
// matched RERUN_NOT_A_QUESTION_RE's wording (worded "not a design question," not "no
// design question") NOR the structural gate just below (result.forcedSummary was false --
// the model voluntarily concluded with a clean RESOLUTION line rather than being cut off
// mid-turn -- and captured zero edits, so the OTHER branch's "capturedDiff truthy"
// requirement didn't hold either). Two independent misses on the SAME real, legitimate
// case. Chasing more phrasings is a losing regex arms race (Second Brain
// [[dspy-signatures]] research: DSPy constrains an output field's vocabulary with
// Literal[...] rather than inferring meaning from free text after the fact) --
// BLOCKER_TYPE_RE reads the explicit, fixed-vocabulary `BLOCKER-TYPE:` line
// local-agentic-write-draft.js's own prompt contract now requires immediately after
// `RESOLUTION: needs-human-decision`. When present, it is AUTHORITATIVE -- it wins over
// both regex/structural heuristics below rather than needing to also satisfy them.
// Capture helper: extract the last tool call from an implement pass transcript plus
// the model's final text, lane/sandbox state. Used when a pass is classified
// BLOCKER-TYPE: infra-error so the evidence (failing tool, error tail, final text) is
// kept on the task instead of lost -- without this, ~16% of cloud-lane drafts failed
// with a content-free "infra-error" line and no way to find the recurring cause.
// Fields are trimmed to the limits requested by the task (300 args, 600 error/finalText,
// 2000 history-detail). `finalText` is the model's last text response (or empty string
// if none); `lane` is the worker/lane id; `sandbox` is the sandbox state line.
// True when one toolCallLog entry is a failed call: an error on the entry, or a result object that carries a text `error` (a refused path, an unknown tool, a thrown handler).
function toolCallFailed(entry) {
  if (!entry) return false;
  if (entry.error) return true;
  const r = entry.result;
  if (!(r && typeof r === 'object' && !Array.isArray(r))) return false;
  if (typeof r.error === 'string' && r.error) return true;
  // A bash/run_bash result carries exitCode and stderr. exitCode 0 is never a failure. exitCode null means the process never ran (a sandbox spawn failure), and a non-zero exit with stderr, or stderr naming a sandbox-spawn failure (spawnSync ... ETIMEDOUT, bwrap, EAGAIN), is a failure too.
  if (!Object.prototype.hasOwnProperty.call(r, 'exitCode')) return false;
  if (r.exitCode === 0) return false;
  if (r.exitCode === null) return true;
  const stderr = typeof r.stderr === 'string' ? r.stderr : '';
  return stderr.trim() !== '' || /spawnSync .* ETIMEDOUT|\bbwrap\b|\bEAGAIN\b/.test(stderr);
}

// The error text of the LAST tool call when that call failed, else ''. A refusal such as 'root is not an accessible repo' is evidence of a missing or misdirected target.
function lastToolFailureText(toolCallLog) {
  const log = Array.isArray(toolCallLog) ? toolCallLog : [];
  const last = log[log.length - 1];
  if (!toolCallFailed(last)) return '';
  const raw = last.error || (last.result && last.result.error);
  if (raw) return typeof raw === 'string' ? raw : String(raw.message || '');
  // A failed bash call that wrote no error text (a sandbox spawn failure): its stderr is the evidence.
  return last.result && typeof last.result.stderr === 'string' ? last.result.stderr : '';
}

function buildInfraErrorDetail({ toolCallLog, finalText, lane, sandbox }) {
  const trim = (s, max) => {
    if (s == null) return '';
    const str = String(s);
    return str.length <= max ? str : str.slice(0, max);
  };
  const log = Array.isArray(toolCallLog) ? toolCallLog : [];
  if (log.length === 0) {
    return { tool: null, note: 'no tool call in transcript' };
  }
  const last = log[log.length - 1];
  const toolName = last && last.tool ? String(last.tool) : null;
  const argsRaw = last && last.args != null ? last.args : '';
  const argsStr = typeof argsRaw === 'string' ? argsRaw : JSON.stringify(argsRaw);
  const resultRaw = last && (last.error || last.result || last.output);
  // A failed tool call is { error: '...' } (src/local-tool-client.js); anything else is a result. Only a failure is stored as an error: a listing or a match list is a result,
  // however the model then tagged the pass (2026-12-17: 6 of 9 first builds tagged infra-error had a successful last call, logged as 'a tool/environment failure').
  const toolFailed = toolCallFailed(last);
  let errorTail = '';
  if (resultRaw != null && toolFailed) {
    if (typeof resultRaw === 'string') {
      errorTail = resultRaw;
    } else if (resultRaw.message) {
      errorTail = String(resultRaw.message);
    } else if (resultRaw.error) {
      errorTail = typeof resultRaw.error === 'string' ? resultRaw.error : String(resultRaw.error);
    } else {
      errorTail = JSON.stringify(resultRaw);
    }
  }
  const finalTextTrimmed = trim(finalText == null ? '' : finalText, 600);
  return {
    tool: toolName,
    args: trim(argsStr, 300),
    error: trim(errorTail, 600),
    toolFailed,
    ...(toolFailed || resultRaw == null ? {} : { result: trim(typeof resultRaw === 'string' ? resultRaw : JSON.stringify(resultRaw), 300), note: 'the last tool call succeeded' }),
    finalText: finalTextTrimmed,
    lane: lane == null ? null : String(lane),
    sandbox: sandbox == null ? null : String(sandbox),
  };
}

const BLOCKER_TYPE_RE = /BLOCKER-TYPE:\s*(design-question|budget-exhausted|infra-error|missing-prerequisite|worker-infra-fault)\b/i;

// 2026-11 (misdirected-task fix): when an implement pass tags BLOCKER-TYPE: infra-error,
// the agent's own report may in fact show the failure is NOT a tool/environment fault
// but a task-routing problem -- the target code, file, or branch does not exist in the
// assigned repository. A retry would hit the same wrong checkout or missing branch and
// fail identically, so the task never progresses. This function detects that signal so
// the pipeline can reclassify the block as a routing/escalation problem instead of a
// transient infra failure. Returns the extracted target description (e.g. "branch
// 'foo' does not exist in this repository") or null if no missing-target signal is
// present. The regexes are drawn from real agent reports observed in the stalled queue:
// they are deliberately narrow (multi-word phrases, not bare tokens) to avoid false
// positives on legitimate infra failures that happen to mention "repo" or "branch"
// incidentally.
const MISSING_TARGET_SIGNALS = [
  /does not exist in any repo I can access/i,
  /is misdirected to the wrong repository/i,
  /the requested branch does not exist in this repository/i,
  /target code.*not found/i,
  /file.*absent from checkout/i,
  /branch.*does not exist.*repository/i,
  /code.*not present in.*repo/i,
  /repository.*does not contain/i,
  /no matching file.*in this repo/i,
  /requested path.*not found in/i,
  /target\s+\S+\s+does not exist/i,
  /the\s+\S+\s+branch does not exist/i,
  /not registered as an accessible root/i,
  /is not accessible from this session/i,
  /list_roots returned only the primary root/i,
  /is not an accessible (repo|root)\b/i,
  /not inside any accessible (repo|root)\b/i,
  /refusing to read:/i,
  /call list_roots\b/i,
  /\b(repo|repository|path|root)\b[^.\n]{0,60}\b(refused|not accessible)\b/i,
  /\b(tool|command|binary)\b[^.\n]{0,60}\bnot installed\b/i,
  /\b(input|inputs|file|files)\b[^.\n]{0,60}\bnot reachable\b/i,
];

function detectMissingTargetReport(summary) {
  if (!summary || typeof summary !== 'string') return null;
  for (const pattern of MISSING_TARGET_SIGNALS) {
    const match = pattern.exec(summary);
    if (match) {
      // Extract a useful target description: grab ~200 chars around the match for context
      const start = Math.max(0, match.index - 50);
      const end = Math.min(summary.length, match.index + match[0].length + 150);
      return summary.slice(start, end).trim();
    }
  }
  return null;
}

// Finds the FIRST top-level `[...]` array in text by depth-counting brackets (both `[`/`]`
// and `{`/`}`, since the array's own elements are objects) while skipping over string
// content -- unlike a plain `/\[[\s\S]*\]/` regex, this can't be dragged past the real
// array's end by a LATER, unrelated `]` anywhere else in the text. Confirmed live
// 2026-09-07: a multi-turn agentic implement pass answering RESOLUTION: decompose
// routinely appends conversational commentary AFTER the JSON array ("...let me know if
// you'd prefer a different grouping [e.g. merging steps 2 and 3]") -- the old greedy
// regex extended its match all the way to THAT bracket, corrupting the extracted
// substring and making JSON.parse fail on an otherwise perfectly well-formed array. The
// task's own history read exactly like that failure: "RESOLUTION: decompose but no
// valid JSON array of sub-tasks followed it," even though a real array clearly did.
// Depth-counts one bracket-balanced span starting AT the given `[` position (skipping
// over string content so a literal `[`/`]` inside a quoted value can't miscount), and
// returns { text, nextSearchFrom } -- the matched span, and where to resume looking for
// a NEXT candidate `[` if this one turns out not to be the real array (its own opening
// bracket, so the next indexOf('[', nextSearchFrom) can't just re-find the same one).
// Returns null if this particular `[` is never closed (truncated response).
function balancedBracketSpanAt(s, start) {
  let depth = 0;
  let inString = null;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (ch === '\\') { i++; continue; }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inString = ch; continue; }
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) return { text: s.slice(start, i + 1), nextSearchFrom: start + 1 };
    }
  }
  return null;
}

// Tries EVERY top-level `[...]` span in text, in order, and returns the first one that's
// actually valid JSON AND an array -- not just the first balanced-bracket-looking span.
// Confirmed live 2026-09-07 this needs to check more than one candidate in BOTH
// directions: a multi-turn agentic implement pass can append commentary containing a
// bracket AFTER the real array ("...a different grouping [e.g. merging 2 and 3]" --
// which used to make the old greedy `/\[[\s\S]*\]/` regex swallow past the real array's
// end), and can equally well put one BEFORE it ("splitting into pieces [roughly 2 or 3]
// based on..." -- which would make a naive "first bracket span, stop" scan return that
// prose instead of ever reaching the real array a few lines later). Trying candidates in
// order and moving on when one fails to parse handles either shape without needing to
// guess which one occurred.
function extractFirstJsonArray(text) {
  const s = text || '';
  let from = 0;
  for (;;) {
    const start = s.indexOf('[', from);
    if (start === -1) return null;
    const span = balancedBracketSpanAt(s, start);
    if (!span) return null; // unclosed -- nothing later in a truncated response can help either
    try {
      const parsed = JSON.parse(span.text);
      if (Array.isArray(parsed)) return span.text;
    } catch { /* not this one -- try the next candidate */ }
    from = span.nextSearchFrom;
  }
}

// A RESOLUTION: decompose response is expected to be followed by a JSON array of 2+
// {title, rawText} sub-tasks. Deliberately permissive -- pulls the first bracketed JSON
// array found anywhere after the RESOLUTION line (via extractFirstJsonArray, not a plain
// regex -- see its own header) and drops malformed entries rather than failing the whole
// batch. An optional integer `after` (0-based index of an EARLIER sub-task) is preserved
// -- queueSubTasks turns it into a `dependsOn` edge so a piece that can't start until an
// earlier one is merged waits for it.
function parseSubTaskProposals(text) {
  const candidate = extractFirstJsonArray(text);
  if (!candidate) return null;
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const cleaned = parsed
    .filter((t) => t && typeof t.title === 'string' && t.title.trim() && typeof t.rawText === 'string' && t.rawText.trim())
    .map((t) => {
      const out = { title: t.title.trim(), rawText: t.rawText.trim() };
      if (Number.isInteger(t.after) && t.after >= 0) out.after = t.after;
      const prereq = validPrerequisiteHubs(t.prerequisiteHubs);
      if (prereq) out.prerequisiteHubs = prereq;
      const files = validProposalFiles(t.files);
      if (files) out.files = files;
      return out;
    });
  return cleaned.length ? cleaned : null;
}

// Root-caused live 2026-09-14 (pidfile-gate acceptance test task, 4 straight rejections
// before a human manually re-specified the task): every adhocResolution==='decompose' call
// site (the preliminary check in draft-context.js, and the post-exhaustion/repeated-
// decompose backstops in local-agentic-write-draft.js) stamped task.implementResponse to a
// content-free templated sentence ("Preliminary size check: this task spans N independent
// pieces..." / "Auto-decomposed after ... (N pieces)."), NEVER the actual subTaskProposals
// content -- while task-sources.js's own ADHOC_DECOMPOSE_GUIDANCE prompt text has *always*
// told the reviewer to "judge ONLY the actual DECOMPOSITION in the IMPLEMENT draft below"
// and check per-deliverable coverage against it. The reviewer was asked to judge coverage
// against sub-tasks it was structurally never shown -- so a genuinely good decomposition
// and a genuinely empty one looked identical from the review prompt's point of view, and
// review correctly (from what it could see) rejected both. This renders the real proposals
// into implementResponse so the review pass -- and the guidance's coverage-check
// instructions -- actually has something to judge.
function formatSubTaskProposalsForReview(subTasks) {
  if (!Array.isArray(subTasks) || subTasks.length === 0) return '';
  return subTasks
    .map((t, i) => {
      const dep = Number.isInteger(t.after) ? ` (after piece ${t.after + 1})` : '';
      const files = Array.isArray(t.files) && t.files.length ? `\n   Files: ${t.files.join(', ')}` : '';
      const covers = Array.isArray(t.covers) ? `\n   Covers parent acceptance lines: ${t.covers.length ? t.covers.join(', ') : 'none'}` : '';
      return `${i + 1}. ${t.title}${dep}\n   ${t.rawText}${files}${covers}`;
    })
    .join('\n');
}

// Optional multiple-choice shortcut for a needs-human-decision resolution: an `OPTIONS:`
// header followed by `N. label :: description` lines. Best-effort -- requires 2+
// well-formed lines, otherwise the plain-English open question is the only surface.
const OPTIONS_LINE_RE = /^\s*\d+\.\s*(.+?)\s*::\s*(.+?)\s*$/;
function parseClarificationOptions(text) {
  const lines = (text || '').split('\n');
  const headerIdx = lines.findIndex((l) => /^OPTIONS:\s*$/.test(l));
  if (headerIdx === -1) return null;
  const options = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) { if (options.length) break; else continue; }
    const m = line.match(OPTIONS_LINE_RE);
    if (!m) break;
    const label = m[1].trim();
    const description = m[2].trim();
    if (label && description) options.push({ label, description });
  }
  return options.length >= 2 ? options : null;
}

// Resolves the standard worktree/branch names for one agentic draft. Both are
// deterministic, derived only from task.id, so anything found at these paths on a retry
// can only be OUR OWN stale leftover from an interrupted prior attempt. The worktree
// folder name carries the task's project label (e.g. `${projectLabel}-adhoc-worktree-${taskId}`)
// so the model can tell which repo it is working in -- without this, a feature-forge task
// would get an `agent-manager-adhoc-worktree-*` path and misread it as the wrong repo.
function agenticWorktreePaths(taskId, projectLabel) {
  const label = projectLabel || 'agent-manager'; // fallback for legacy callers
  return {
    worktreeDir: path.join(os.tmpdir(), `${label}-adhoc-worktree-${taskId}`),
    branchName: `throwaway/adhoc-${taskId}`,
  };
}

// Creates the isolated scratch worktree: fetch the base branch, force-clear any stale
// leftover from a prior interrupted attempt at this SAME task.id, then `git worktree add`
// fresh. Returns { ok: true } or { ok: false, reason }. See adhoc-agentic-draft.js's own
// original comments (2026-08-25 incidents) for why the pre-cleanup is unconditional and
// why `fs.rmSync` is needed on top of `git worktree remove`.
// Config key (new): `adhocAnchorPaths` on the top-level config, an array of repo-relative paths that must exist in a fresh adhoc worktree.
// Optional: when absent or not an array, no anchor check runs.
function configuredAdhocAnchorPaths() {
  let cfg;
  try { cfg = getConfig(); } catch (e) {
    // No pipeline config (e.g. AGENT_MANAGER_REPO_ROOT unset): no anchor list, so the check is skipped rather than crashing the worktree setup.
    console.warn('createAdhocWorktree: no config for adhocAnchorPaths, skipping anchor check:', e.message);
    return undefined;
  }
  const v = cfg.adhocAnchorPaths;
  return Array.isArray(v) ? v : undefined;
}

// resolveDraftBase(mainBranch, repoRoot): returns the ref to use as the draft base. Prefers the synced local `master` (moved by the heartbeat code sync) so the
// worktree starts from the same base the primary merges into; falls back to `origin/master` when the sync state is missing or the synced sha is not an ancestor of local master.
// The fallback keeps the old behavior for nodes that have not yet run a sync or whose sync recorded a bad ref.
// Only for a draft whose base IS master. A repair or a stacked child passes its own branch: local master is "ahead" of every branch cut before the last merge, so
// comparing the two started those drafts on master, without the branch's work (2026-12-24 to 12-26: repairs answered 'the checkout is not at the branch tip').
function resolveDraftBase(mainBranch, repoRoot) {
  if (mainBranch !== 'master') return `origin/${mainBranch}`;
  let localMaster;
  try {
    localMaster = runGit(['rev-parse', 'master'], repoRoot).trim();
  } catch (e) {
    return `origin/${mainBranch}`; // no local master: fall back
  }
  // Check if the local master is ahead of origin/master (i.e. has been synced)
  let behindCount;
  try {
    behindCount = parseInt(runGit(['rev-list', '--count', `origin/${mainBranch}..master`], repoRoot).trim(), 10);
  } catch (e) {
    return `origin/${mainBranch}`; // cannot count: fall back
  }
  if (Number.isFinite(behindCount) && behindCount > 0) {
    return 'master'; // local master is ahead: use it
  }
  return `origin/${mainBranch}`; // same or behind: use origin
}

// `anchorPaths` (optional 5th argument) overrides the config key; undefined reads the config key.
function prepareAdhocWorktree(resolvedRepoRoot, mainBranch, worktreeDir, branchName, anchorPaths, groundingSha) {
  try {
    runGit(['fetch', 'origin', mainBranch], resolvedRepoRoot);
  } catch (e) {
    // A crash can leave 0-byte refs / loose objects that make every fetch fail ("bad object", "object file ... is empty"). Move them aside once and fetch again
    // (src/lib/git-empty-files.js); the reason names what was moved, so an inconclusive review says which files broke it.
    const heal = healAfterGitError(resolvedRepoRoot, e);
    let err = e;
    if (heal.moved.length) {
      try { runGit(['fetch', 'origin', mainBranch], resolvedRepoRoot); err = null; } catch (e2) { err = e2; }
    }
    if (err) return { ok: false, reason: `could not fetch origin/${mainBranch} before starting adhoc worktree: ${err.message}${heal.moved.length ? ` (after it ${describeHeal(heal)})` : ''}` };
  }

  try { runGit(['worktree', 'remove', '--force', worktreeDir], resolvedRepoRoot); } catch (e) { console.warn('createAdhocWorktree: pre-cleanup worktree remove failed', worktreeDir, e.message); }
  try { fs.rmSync(worktreeDir, { recursive: true, force: true }); } catch (e) { console.warn('createAdhocWorktree: pre-cleanup fs.rmSync failed', worktreeDir, e.message); }
  // 2026-09-07, Grimmethy (live-caught: "selecting it cleared the queued task but the
  // decompose task itself didn't get queued"): `git worktree remove` operates on the
  // WORKING directory and can legitimately fail with "not a working tree" when that
  // directory is already gone (the normal, harmless case above) -- but it does nothing
  // for a stale/orphaned ADMINISTRATIVE entry under .git/worktrees/<name>/ whose target
  // directory is gone for some OTHER reason (e.g. a SIGKILL landing mid a worktree
  // operation, which chat-preempt/the assign-task override both do routinely and by
  // design). A corrupted leftover entry there makes the SAME name's next `git worktree
  // add` fail outright ("fatal: not a git repository: .../.git/worktrees/<name>"),
  // confirmed live for this exact task's own worktree name -- `git worktree prune` is
  // the actual, correct cleanup for that case (removes administrative entries whose
  // target is gone; a no-op, never destructive, when there's nothing stale to prune).
  // Below DRAFT_FAILURE_RETRY_LIMIT this failure is silently retried by the next tick's
  // leftover-drafting resume with no visible sign anything went wrong in between -- this
  // closes the failure class instead of relying on a retry to eventually work around it.
  try { runGit(['worktree', 'prune'], resolvedRepoRoot); } catch (e) { console.warn('createAdhocWorktree: pre-cleanup worktree prune failed', e.message); }
  try { runGit(['branch', '-D', branchName], resolvedRepoRoot); } catch (e) { console.warn('createAdhocWorktree: pre-cleanup branch -D failed', branchName, e.message); }

  // groundingSha: the commit the draft was grounded against. When recorded, the worktree is built from exactly that commit, so the tracked files match
  // the state the diff was generated against. Without it the old origin/<main> base is kept and the result says 'base unverified'.
  let base;
  let baseNote = null;
  if (typeof groundingSha === 'string' && groundingSha.trim()) {
    try {
      base = runGit(['rev-parse', '--verify', '--quiet', `${groundingSha.trim()}^{commit}`], resolvedRepoRoot).trim();
    } catch (e) {
      return { ok: false, reason: `grounding error: groundingSha ${groundingSha.trim()} is not a commit in this repository, so the draft cannot be grounded against it` };
    }
  } else {
    base = resolveDraftBase(mainBranch, resolvedRepoRoot);
    baseNote = 'base unverified';
  }
  try {
    runGit(['worktree', 'add', worktreeDir, '-b', branchName, base], resolvedRepoRoot);
    if (!registerDraftWorktree(resolvedRepoRoot, worktreeDir)) throw new Error('the new worktree is not listed by the repository');
  } catch (e) {
    return { ok: false, reason: `could not create adhoc scratch worktree: ${e.message}` };
  }
  // Anchor check: the fresh worktree must contain the plan's anchor files, or it is the wrong repo. Runs before any dependency copy. The worktree is
  // left in place for inspection. nonRetryable: the claim path blocks without counting a retry.
  const resolvedAnchors = anchorPaths !== undefined ? anchorPaths : configuredAdhocAnchorPaths();
  if (Array.isArray(resolvedAnchors) && resolvedAnchors.length) {
    const owns = assertOwnsPlan({ worktreeDir, anchorPaths: resolvedAnchors });
    if (!owns.ok) return { ok: false, reason: `anchor check failed: worktree does not own plan paths: ${owns.missing.join(', ')}`, nonRetryable: true };
  }
  // A private copy of the repo's installed node_modules, so a JS/TS draft can really run tsc / build / tests (see lib/draft-sandbox.js). Never
  // fails the worktree: without it the draft simply has no toolchain, exactly as before.
  const nodeModules = copyNodeModules(resolvedRepoRoot, worktreeDir);
  // A Python repo's private .venv copy, so a draft can import its dependencies and really run its tests (see copyPythonVenv). Never fails the worktree.
  const venv = copyPythonVenv(resolvedRepoRoot, worktreeDir);
  if (venv.copied && !venv.already) console.error(`[draft-sandbox] copied .venv into ${path.basename(worktreeDir)} (${venv.sizeMb ?? '?'} MB, ${venv.ms} ms)`);
  // STDERR, never stdout: local-draft.js's stdout is a machine channel (ONE JSON result line the worker JSON.parses). These two lines were console.log
  // in #420 and made every successful PF draft read as "draft call failed" (58 wasted drafts, 4 tasks sent to needs-clarification, 2026-09-20).
  if (nodeModules.copied) console.error(`[draft-sandbox] copied node_modules into ${path.basename(worktreeDir)} (${nodeModules.sizeMb ?? '?'} MB, ${nodeModules.ms} ms)`);
  else if (nodeModules.reason && !/no package\.json/.test(nodeModules.reason)) console.error(`[draft-sandbox] no node_modules in the draft sandbox: ${nodeModules.reason}`);
  return { ok: true, nodeModules, venv, baseNote };
}

// Applies the partial diff an earlier pass landed (task.priorPartialDiff) to the FRESH worktree as uncommitted changes, so a continuation
// builds ON the edits instead of re-deriving them from a text description -- the redo is what burned each continuation's context
// (PropertyForager wiring piece, 2026-09-20: 5 attempts, each re-applying the same imports/deletions before reaching new work). The diff is
// captured `--full-index --binary` (bestEffortDiff), so `git apply` reproduces it exactly; git apply is all-or-nothing, so a failure leaves
// the worktree untouched. Never throws: { applied, chars, reason }. Accepts an optional `versionToken` parameter for the prepare-then-apply
// version handshake: if provided, verifies the current HEAD SHA of the target branch matches the token before applying, preventing
// application to a stale/outdated branch state.
function applyPartialDiff(worktreeDir, diff, options = {}) {
  const text = typeof diff === 'string' ? diff : '';
  if (!text.trim()) return { applied: false, chars: 0, reason: 'empty' };
  
  // Version handshake: if a versionToken is provided, verify the current HEAD SHA matches
  // before applying the diff. This prevents applying changes to a branch that has been
  // modified between preparation and application.
  if (options.versionToken) {
    const { branchName, gitRunner } = options;
    if (branchName && gitRunner && gitRunner.revParseHead) {
      try {
        const currentHead = gitRunner.revParseHead(branchName);
        if (currentHead !== options.versionToken) {
          return { 
            applied: false, 
            chars: text.length, 
            reason: `version mismatch: branch ${branchName} HEAD changed from ${options.versionToken.slice(0, 7)} to ${currentHead.slice(0, 7)} between prepare and apply` 
          };
        }
      } catch (e) {
        // If we can't verify the version, log a warning but continue with the apply
        // (defensive: don't fail the apply if version check infrastructure is missing)
        console.warn('[applyPartialDiff] version check failed, proceeding without verification:', e.message);
      }
    }
  }
  
  const file = path.join(os.tmpdir(), `agent-manager-partial-${process.pid}-${Date.now()}.patch`);
  try {
    fs.writeFileSync(file, text.endsWith('\n') ? text : `${text}\n`);
    runGit(['apply', '--binary', '--whitespace=nowarn', file], worktreeDir);
    return { applied: true, chars: text.length };
  } catch (e) {
    return { applied: false, chars: text.length, reason: String((e && e.message) || e).slice(0, 300) };
  } finally {
    try { fs.unlinkSync(file); } catch { /* best-effort */ }
  }
}

const diffReconcile = require('./diff-reconcile.js');

// 2026-12-30: a partial diff that no longer applies because its target changed since it was made ('patch does not apply') is reconciled once
// against the file's current contents (diff-reconcile.js) and the reconciled diff is applied. A reconcile that cannot produce an applying diff
// returns { applied:false, reconcileReason } so the caller blocks the task with the file and hunk named.
async function applyPartialDiffWithReconcile(worktreeDir, diff, options = {}) {
  const first = applyPartialDiff(worktreeDir, diff, options);
  if (first.applied || !/patch does not apply/.test(String(first.reason || ''))) return first;
  const { file } = diffReconcile.parseApplyFailure(first.reason);
  if (!file) return first;
  const r = await diffReconcile.reconcileDiff({ diffText: diff, worktree: worktreeDir, file });
  if (!r.ok) return { applied: false, chars: first.chars, reason: first.reason, reconcileReason: r.reason };
  const second = applyPartialDiff(worktreeDir, r.diff, options);
  if (second.applied) return { applied: true, chars: second.chars, reconciled: true };
  return { applied: false, chars: second.chars, reason: second.reason, reconcileReason: `reconciled diff for ${file} did not apply: ${second.reason}` };
}

function cleanupAdhocWorktree(resolvedRepoRoot, worktreeDir, branchName) {
  try { runGit(['worktree', 'remove', '--force', worktreeDir], resolvedRepoRoot); } catch (e) { console.error('[draft-cleanup] git worktree remove', worktreeDir, e.message, e.stack); }
  try { runGit(['branch', '-D', branchName], resolvedRepoRoot); } catch (e) { console.error('[draft-cleanup] git branch -D', branchName, e.message, e.stack); }
}

// Convenience: prepare -> run -> resolve -> cleanup for one agentic draft. `runInWorktree`
// is `(worktreeDir) => Promise<{ response, degenerate?, ... }>` -- the model call, already
// pointed at the worktree. Returns the same shape resolveAgenticDraft does (or
// { succeeded:false, reason } for a worktree-setup failure).
async function runAgenticDraftInWorktree(task, { runInWorktree, modelLabel, repoRoot, retriedForTurnBudget = false, maxTurns } = {}) {
  const resolvedRepoRoot = repoRoot || getConfig().repoRoot;
  const mainBranch = detectDefaultBranch(resolvedRepoRoot);
  // 2026-09-08, root-caused live: a stacked task's worktree used to be built from
  // origin/<mainBranch> unconditionally, so it could never see a sibling's already-
  // committed work still sitting only on the shared (not-yet-merged) stacked branch --
  // reported real files as "absent." resolveGroundingRef returns null for any non-stacked
  // task (the overwhelming majority), so this falls straight through to the old behavior
  // there; it only diverges when task.stacked.branch genuinely exists on origin.
  const groundingBranch = resolveGroundingRef(task, resolvedRepoRoot) || mainBranch;
  // Derive the project label for this repo root so the worktree name identifies the repo
  // (otherwise a feature-forge task gets an `agent-manager-adhoc-worktree-*` path and the
  // model thinks it's in the wrong repo). Falls back to the repo folder name (path.basename) if no project is
  // registered for this root (a freshly cloned repo, before the node's projects.json refresh).
  const projects = listProjects({ activeRepoRoot: resolvedRepoRoot });
  const projectLabel = projects.find((p) => p.repoRoot === resolvedRepoRoot)?.label || path.basename(resolvedRepoRoot);
  const { worktreeDir, branchName } = agenticWorktreePaths(task.id, projectLabel);

  // The recorded groundingSha is read once here and cleared, so a stale value never survives a run (the worktree-prep failure path returns before the record is rewritten).
  const recordedGroundingSha = task.groundingSha;
  delete task.groundingSha;
  const prep = prepareAdhocWorktree(resolvedRepoRoot, groundingBranch, worktreeDir, branchName, undefined, recordedGroundingSha);
  if (!prep.ok) return { succeeded: false, reason: prep.reason };
  // Record the private .venv copy result on the task history, so a draft's venv outcome is visible. A failed write must never fail the draft.
  try {
    const venvInfo = prep.venv || {};
    appendHistoryEvent(task, 'venv-copy', `copied=${venvInfo.copied ?? false} already=${venvInfo.already ?? false} ms=${venvInfo.ms ?? '?'} sizeMb=${venvInfo.sizeMb ?? '?'} reason=${venvInfo.reason ?? 'none'}`);
  } catch (e) {
    console.error('[agentic-draft] could not record the venv-copy history event:', e.message);
  }

  try {
    // The commit the draft starts from, for task.firstBuild (first-build.js).
    // groundingSha: the HEAD this draft was grounded against. Unset when no SHA is available.
    delete task.groundingSha;
    try {
      task._draftBaseSha = runGit(['rev-parse', 'HEAD'], worktreeDir).trim();
      if (task._draftBaseSha) task.groundingSha = task._draftBaseSha;
    } catch (e) { console.warn('[agentic-draft] could not read the draft base commit', e.message); }

    // Continuation / carried-work: put the earlier pass's landed edits on disk before the model starts (see applyPartialDiff).
    let partialDiff = null;
    if (typeof task.priorPartialDiff === 'string' && task.priorPartialDiff.trim()) {
      // Pass the version token from prepareApplyBranch() to verify the branch state
      // hasn't changed between preparation and application. The version token is stored
      // on the task by apply-task.js after prepareApplyBranch() returns.
      const versionOptions = task.applyBranchVersion ? {
        versionToken: task.applyBranchVersion,
        branchName: task.stacked ? task.stacked.branch : `agent/${task.id}`,
      } : {};
      partialDiff = await applyPartialDiffWithReconcile(worktreeDir, task.priorPartialDiff, versionOptions);
      if (partialDiff.reconcileReason) return { succeeded: false, reason: `prior partial diff does not apply to the fresh worktree and could not be reconciled: ${partialDiff.reconcileReason}` };
      appendHistoryEvent(task, 'advisory', partialDiff.applied
        ? `prior partial diff (${partialDiff.chars} chars) applied to the worktree -- the pass builds on it instead of redoing it`
        : `prior partial diff could NOT be applied to the worktree (${partialDiff.reason}) -- falling back to the text description`);
    }
    // A finished patch needs no model. Its change goes through the same checks as a model's.
    const exact = applyExactPatch(task, worktreeDir);
    if (exact) appendHistoryEvent(task, 'implement-started', `applied the exact patch ${exact.sha} (no model call)`);
    const result = exact
      ? { response: 'Applied the exact patch in the request.\nRESOLUTION: implemented', toolCallLog: [], turnsUsed: 0 }
      : await runInWorktree(worktreeDir, { partialDiff, venv: prep.venv });
    const verdict = resolveAgenticDraft(task, { result, worktreeDir, modelLabel, retriedForTurnBudget, maxTurns });
    // No tools ran by design: without this an empty tool log reads as a broken worker (infra-fault-detector.js).
    if (exact) verdict.toolSessionTelemetry = { toolsEnabled: false, toolClientInitialized: false, toolCallCount: 0, toolResultCount: 0, toolFailureReason: null };
    return verdict;
  } finally {
    cleanupAdhocWorktree(resolvedRepoRoot, worktreeDir, branchName);
  }
}

// Early-exit helpers for resolveAgenticDraft's three inline early-exit branches (extracted
// from its body so each path is independently testable). Each takes the shared context
// object resolveAgenticDraft builds -- { task, result, worktreeDir, modelLabel,
// retriedForTurnBudget, summary, meta, bestEffortDiff } -- performs exactly the task
// mutations the inline code used to, and returns exactly the same verdict shape. Pure
// mechanical extraction; no behavior change.

/** Early-exit: the result is degenerate (empty/invalid response). */
function resolveDegenerate(ctx) {
  const { result, retriedForTurnBudget, meta, bestEffortDiff } = ctx;
  return { succeeded: true, blocked: true, blockedReason: `Agentic implement pass degenerate: ${result.degenerate}${retriedForTurnBudget ? ' (retried once at a larger turn budget)' : ''}`, ...meta, capturedDiff: bestEffortDiff() };
}

// premature-stop (2026-12-07 carry, three cloud passes on 2026-12-03): a pass stopped on its own after a few working tool calls, with no edits, and
// its forced final summary turn (sent without tools, see runForcedSummaryTurnBody in local-tool-client.js) claimed the pass had no tools, e.g.
// 'I have no file read, edit, or shell tools here'. That is not an infra error and not a design question: the pass had tools. NO_TOOLS_CLAIM_RE
// matches the three phrasings seen live ('no file read, edit, or shell tools', 'no edit or shell tools', 'no edit or write tool').
const NO_TOOLS_CLAIM_RE = /\bno\s+(?:[a-z_-]+,?\s+){0,6}?tools?\b|\b(?:tools?|edit_file|write_file|run_bash)\s+(?:is|are|was|were)\s+(?:not\s+available|unavailable)\b/i;
const PREMATURE_STOP_RATIO = 0.8;

// 2026-12-24: a forced summary that says there were no tools, after edits already landed, is a stop in the middle of the work, not an infra-error:
// the pass had tools. With a captured diff it continues from that diff (priorPartialDiff) and its note names the files already written; with no
// diff captured it retries with the premature-stop note. A pass whose last tool call really failed returns null and keeps the infra-error path.
function detectEditedNoToolsStop(ctx, capturedDiff, editCalls) {
  const { task, result, summary, meta } = ctx;
  if (!NO_TOOLS_CLAIM_RE.test(String(summary || ''))) return null;
  const log = result.toolCallLog || [];
  if (log.length && toolCallFailed(log[log.length - 1])) return null;
  const written = editCalls.filter((c) => !toolCallFailed(c));
  if (written.length === 0) return null;
  const files = [...new Set(written.map((c) => (c.args && typeof c.args === 'object' && typeof c.args.path === 'string' && c.args.path.trim() ? c.args.path.trim() : 'an unnamed file')))].join(', ');
  const note = `The previous pass stopped in the middle of its work and its forced final summary said it had no tools. It was wrong: you have file tools (read_file, run_bash, edit_file, write_file) for the whole pass. Already written by that pass: ${files}. Finish from the partial diff, then run the tests for the files you changed (node --test) before summarising.`;
  if (!capturedDiff) {
    task.prematureStopNote = note;
    task.retryableDraftBlock = true;
    appendHistoryEvent(task, 'premature-stop', `edits to ${files} landed, forced summary claimed no tools, no diff captured -- retry with the note`);
    return {
      succeeded: true,
      blocked: true,
      blockedReason: `Agentic implement pass stopped mid-work (premature-stop): edits to ${files} landed, but its forced final summary claimed it had no tools -- the pass had tools; no diff could be captured, so requeued with a note, not an infra-error`,
      ...meta,
      capturedDiff: undefined,
    };
  }
  const continuations = Number(task.agenticContinuationCount) || 0;
  if (continuations >= MAX_AGENTIC_CONTINUATIONS) return null;
  task.agenticContinuationCount = continuations + 1;
  task.agenticContinuationNote = note;
  task.priorPartialDiff = capturedDiff;
  task.retryableDraftBlock = true;
  task.isAgenticContinuation = true;
  appendHistoryEvent(task, 'premature-stop', `edits to ${files} landed, forced summary claimed no tools -- continuation ${task.agenticContinuationCount}/${MAX_AGENTIC_CONTINUATIONS} from the partial diff`);
  return {
    succeeded: true,
    blocked: true,
    blockedReason: `Agentic implement pass stopped mid-work (premature-stop): edits to ${files} already landed, and its forced final summary claimed it had no tools -- the pass had tools; requeued as continuation ${task.agenticContinuationCount}/${MAX_AGENTIC_CONTINUATIONS} from the partial diff, not an infra-error`,
    ...meta,
    capturedDiff,
  };
}

/** premature-stop check, shared by resolveNoResolutionForced and resolveNeedsHuman. Returns the block verdict, or null when it does not apply. */
function detectPrematureStop(ctx, capturedDiff) {
  const { task, result, summary, meta } = ctx;
  if (!result || !result.forcedSummary) return null;
  const editCalls = (result.toolCallLog || []).filter((c) => c && /^(edit_file|write_file)$/.test(c.tool));
  if (editCalls.length > 0) return detectEditedNoToolsStop(ctx, capturedDiff, editCalls);
  if (capturedDiff) return null;
  const turnsUsed = result.turnsUsed;
  const maxTurns = Number(ctx.maxTurns) || Number(process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE_MAX_TURNS) || 35;
  if (typeof turnsUsed !== 'number' || turnsUsed >= PREMATURE_STOP_RATIO * maxTurns) return null;
  if (!NO_TOOLS_CLAIM_RE.test(String(summary || ''))) return null;
  task.prematureStop = { turnsUsed, maxTurns };
  const ofTurns = require('./implement-stop-reason.js').hasNoTurnCap(task) ? `${turnsUsed} turns (no turn limit)` : `${turnsUsed} of ${maxTurns} turns`;
  task.prematureStopNote = `The previous pass stopped after ${ofTurns} without editing and then said it had no tools. It was wrong: you have file tools (read_file, run_bash, edit_file, write_file) for the whole pass. Make the edits with them before summarising; only the final summary turn runs without tools.`;
  task.retryableDraftBlock = true;
  appendHistoryEvent(task, 'premature-stop', `${ofTurns}, no edits, forced summary claimed no tools`);
  return {
    succeeded: true,
    blocked: true,
    blockedReason: `Agentic implement pass stopped early (premature-stop): ${ofTurns}, no edits, and its forced final summary claimed it had no tools -- the pass had tools; requeued with a note, not an infra-error`,
    ...meta,
    capturedDiff: undefined,
  };
}

// A run with no turn limit is never told it ran out of turns (implement-stop-reason.js hasNoTurnCap).
const runUncapped = (task) => require('./implement-stop-reason.js').hasNoTurnCap(task);

/** Early-exit: no RESOLUTION line, but runPlanWithTools' forced final no-tools turn produced a forced summary. */
function resolveNoResolutionForced(ctx) {
  const { task, result, summary, meta, bestEffortDiff } = ctx;
  const capturedDiff = bestEffortDiff();
  const prematureStop = detectPrematureStop(ctx, capturedDiff);
  if (prematureStop) return prematureStop;
  const edits = ((result && result.toolCallLog) || [])
    .filter((c) => c && /^(edit_file|write_file)$/.test(c.tool)).length;
  // The failure class this whole grounding change targets: the model spent its entire
  // turn budget exploring and never edited a single file (no edit/write calls, empty
  // worktree). A hardcoded "needs-human-decision" placeholder is neither a real
  // question nor a retryable state -- record a clean, honest block that
  // reject-retry-check.js can requeue once with the plan + prior-investigation map.
  if (edits === 0 && !capturedDiff) {
    task.turnBudgetExhausted = true;
    task.retryableDraftBlock = true;
    // Sticky (survives reject-retry-check's reset of turnBudgetExhausted): a leaf that
    // has demonstrably blown a full budget with zero edits is NOT confirmed-atomic --
    // local-agentic-write-draft.js's leafDecomposeLocked() reads this to let it
    // choose RESOLUTION: decompose on the next pass.
    task.turnBudgetExhaustedBefore = true;
    return {
      succeeded: true,
      blocked: true,
      blockedReason: runUncapped(task)
        ? 'Agentic implement pass stopped without making any edits -- likely needs grounding or a smaller scope'
        : 'Agentic implement pass exhausted its turn budget without making any edits -- likely needs grounding or a smaller scope',
      ...meta,
      capturedDiff: undefined,
    };
  }
  // 2026-11-02 (stalled-task loop: 40 needs-clarification tasks, 31 premium, all parked as 'design-decision' with the placeholder below as their only question):
  // the pass spent its turns, the forced final turn produced NO text, and either edits landed that no diff captured or a partial diff exists. That is the same
  // budget exhaustion the explicit BLOCKER-TYPE: budget-exhausted path handles, not a question for a human. Same ladder: a partial diff continues (bounded by
  // MAX_AGENTIC_CONTINUATIONS), otherwise flag the exhaustion (sticky, which also unlocks RESOLUTION: decompose for a leaf) and requeue as a retryable block.
  // 2026-12-13: a final turn that ignored the demand for a RESOLUTION: line but left a partial diff is the same cut-off, not a question (11 of the
  // first-attempt failures 2026-12-06..13 were parked for a person this way).
  const cutOffWithDiff = !!(result && result.forcedSummaryNonCompliant && capturedDiff);
  // 2026-12-14 (work-queue HUB0001-09): a pass the model's CONTEXT stopped (13 of 35 turns used) is not out of turns, and running the same size again fills the context
  // again, so it is never continued: it takes the exhaustion path below, which flags the piece for a split (sticky turnBudgetExhaustedBefore) and says why.
  const byContext = !!(result && result.forcedSummaryReason === 'context');
  if (!String(summary || '').trim() || cutOffWithDiff) {
    const continuations = Number(task.agenticContinuationCount) || 0;
    if (capturedDiff && continuations < MAX_AGENTIC_CONTINUATIONS && !byContext) {
      task.agenticContinuationCount = continuations + 1;
      task.agenticContinuationNote = `the pass ${runUncapped(task) ? 'stopped' : 'ran out of turns'} and its forced final turn gave no resolution; finish from the partial diff`;
      task.priorPartialDiff = capturedDiff;
      task.retryableDraftBlock = true;
      task.isAgenticContinuation = true;
      return {
        succeeded: true,
        blocked: true,
        blockedReason: `Agentic implement pass ${runUncapped(task) ? 'stopped' : 'ran out of turns'} with partial work and no resolution -- requeued as continuation ${task.agenticContinuationCount}/${MAX_AGENTIC_CONTINUATIONS}`,
        ...meta,
        capturedDiff,
      };
    }
    task.turnBudgetExhausted = true;
    task.retryableDraftBlock = true;
    task.turnBudgetExhaustedBefore = true;
    return {
      succeeded: true,
      blocked: true,
      blockedReason: byContext
        ? 'Agentic implement pass stopped because its context filled up (not because it ran out of turns) -- not a design question; requeued to be split into smaller pieces, not run again at the same size'
        : runUncapped(task)
          ? 'Agentic implement pass stopped and its forced final turn gave no resolution -- not a design question; requeued for a smaller scope'
          : 'Agentic implement pass ran out of turns and its forced final turn gave no resolution -- budget exhaustion, not a design question; requeued for a smaller scope',
      ...meta,
      capturedDiff: undefined,
    };
  }
  // Otherwise the model got somewhere (partial work in the worktree, or the forced
  // summary produced real content) -- keep the existing human-clarification path.
  task.adhocResolution = 'needs-human-decision';
  task.rawDiff = '';
  task.implementResponse = summary
    || `(the agentic implement pass ${runUncapped(task) ? 'stopped' : 'ran out of turns'} before reaching a conclusion; see its recorded tool activity for what it had investigated)`;
  // 2026-09-16, pipeline hardening: result.forcedSummaryNonCompliant means the model
  // ignored runPlanWithTools' own explicit, bounded, twice-repeated demand for a
  // RESOLUTION: line -- a mechanical gate/model-compliance failure, NOT the same kind
  // of thing as a genuine RESOLUTION: needs-human-decision the model actually chose.
  // Confirmed live: this exact shape stranded a task with a fully correct diff already
  // sitting in its own history behind a human-only queue, twice in a row, because
  // nothing distinguished "the model declined to decide" from "the model never even
  // tried to answer the question this turn asked." Stamped here so a future triage
  // pass (or a human reading the task) can tell the two apart without re-deriving it
  // from the raw transcript.
  if (result && result.forcedSummaryNonCompliant) task.forcedSummaryNonCompliant = true;
  return { succeeded: true, blocked: false, needsClarification: true, ...meta, capturedDiff };
}

/** Early-exit: no RESOLUTION line and no forced summary -- cannot determine outcome. */
function resolveNoResolutionUnforced(ctx) {
  const { retriedForTurnBudget, meta, bestEffortDiff } = ctx;
  const budgetNote = retriedForTurnBudget
    ? ' -- ran out of turns twice in a row; a larger budget alone will not fix this'
    : '';
  return { succeeded: true, blocked: true, blockedReason: `Agentic implement pass did not end with a RESOLUTION: line -- cannot determine outcome${budgetNote}`, ...meta, capturedDiff: bestEffortDiff() };
}

// The three RESOLUTION: decompose sub-branches, extracted from resolveAgenticDraft
// (HUB0080 2/3) so each case is independently testable. Each takes the same shared
// `ctx` object the early-exit helpers above receive, plus `subTasks` (and `resolution`
// for the many case) which the dispatch in resolveAgenticDraft adds. The bodies are
// the moved inline code verbatim -- no behavior change.

/** Decompose, n === 0: said "split it" but produced no usable sub-task JSON. */
function resolveDecomposeZero(ctx) {
  const { task, summary, meta, bestEffortDiff } = ctx;
  // The model reached a conclusion ("this is too big, split it") but produced no
  // usable sub-task JSON at all.
  //
  // If it made REAL edits first, that is "I did part of it then ran low on turns/
  // confidence" -- redirect to a CONTINUATION (finish what you started) exactly like
  // the n >= 2 case does, rather than blocking and throwing
  // the partial work away.
  // Confirmed live 2026-09-02 (second-brain note-graph task): two passes each made
  // several successful edit_file calls, then answered RESOLUTION: decompose with
  // malformed JSON -- every retry restarted from origin/master.
  const partialDiff = bestEffortDiff();
  const priorContinuations = Number(task.agenticContinuationCount) || 0;
  if (partialDiff && priorContinuations < MAX_AGENTIC_CONTINUATIONS) {
    task.agenticContinuationCount = priorContinuations + 1;
    task.agenticContinuationNote = summary;
    task.priorPartialDiff = partialDiff;
    task.retryableDraftBlock = true;
    task.isAgenticContinuation = true;
    return {
      succeeded: true,
      blocked: true,
      blockedReason: `Agentic implement pass made partial edits then chose RESOLUTION: decompose with no usable pieces -- requeued as continuation ${task.agenticContinuationCount}/${MAX_AGENTIC_CONTINUATIONS} to finish`,
      ...meta,
      capturedDiff: partialDiff,
    };
  }
  // No partial work (or continuation budget spent): redraft-eligible with a format
  // reminder. Sticky count of "said decompose, gave nothing usable" passes: local-
  // agentic-write-draft.js's repeated-decompose backstop fires once this reaches 2 (do
  // the split in a single clean call rather than requeue toward escalation).
  // reject-retry-check.js does not reset it.
  task.decomposeBlockCount = (Number(task.decomposeBlockCount) || 0) + 1;
  task.retryableDraftBlock = true;
  return { succeeded: true, blocked: true, blockedReason: 'Agentic implement pass said RESOLUTION: decompose but no valid JSON array of {title, rawText} sub-tasks followed it', ...meta, capturedDiff: bestEffortDiff() };
}

/** Decompose, n === 1: "decompose" into one sub-task means "this is atomic" -- re-scope once, else escalate. */
function resolveDecomposeOne(ctx) {
  const { task, summary, meta, bestEffortDiff, subTasks } = ctx;
  // A "decompose" into exactly ONE sub-task is the model saying "this is atomic" --
  // usually it just could not commit to editing. Treat the single sub-task as a
  // sharper re-scope of THIS task and requeue once (reject-retry-check.js swaps in the
  // sharper rawText). If it decomposes-to-one AGAIN after being re-scoped, that is a
  // real signal it needs a human -- escalate instead of looping.
  if (task.rescopedFromDecompose === true) {
    task.adhocResolution = 'needs-human-decision';
    task.rawDiff = '';
    task.implementResponse = `${summary}\n\n(decomposed to a single atomic sub-task twice without implementing it -- needs a human)`;
    return { succeeded: true, blocked: false, needsClarification: true, ...meta };
  }
  task.rescopedFromDecompose = true;
  task.rescopedRawText = subTasks[0].rawText;
  // Also a "said decompose, not implementable as given" pass -- counts toward the
  // repeated-decompose backstop (see the zero-sub-task case above).
  task.decomposeBlockCount = (Number(task.decomposeBlockCount) || 0) + 1;
  task.retryableDraftBlock = true;
  return { succeeded: true, blocked: true, blockedReason: 'Agentic pass re-scoped this to a single sharper sub-task; requeued once for a focused implement pass', ...meta, capturedDiff: bestEffortDiff() };
}

/** Decompose, n >= 2: redirect partial work to a continuation first, else accept the split. */
function resolveDecomposeMany(ctx) {
  const { task, summary, meta, bestEffortDiff, resolution, subTasks } = ctx;
  // A pass that made REAL edits and then answered RESOLUTION: decompose is not "this
  // can't be one change" -- it is "I did part of it and ran low on turns/confidence."
  // Accepting the split here discards that partial work (rawDiff = '') AND routinely
  // drops whatever the model already finished from the sub-task list (root-caused live
  // 2026-09-02 via the plugins-marketplace endpoint task: tier 3 wrote the catalog
  // validators in app.py, then split into "seed file" + "test file" and the endpoint
  // itself -- the actual deliverable -- silently vanished). Redirect it to a CONTINUATION
  // (finish what you started), same mechanism the needs-human-decision branch uses,
  // bounded by MAX_AGENTIC_CONTINUATIONS. Only once that budget is spent and it STILL
  // wants to split do we accept the decompose.
  const decomposeDiff = bestEffortDiff();
  const continuations = Number(task.agenticContinuationCount) || 0;
  if (decomposeDiff && continuations < MAX_AGENTIC_CONTINUATIONS) {
    task.agenticContinuationCount = continuations + 1;
    task.agenticContinuationNote = summary;
    task.priorPartialDiff = decomposeDiff;
    task.retryableDraftBlock = true;
    task.isAgenticContinuation = true;
    return {
      succeeded: true,
      blocked: true,
      blockedReason: `Agentic implement pass made partial edits then chose RESOLUTION: decompose -- requeued as continuation ${task.agenticContinuationCount}/${MAX_AGENTIC_CONTINUATIONS} to finish before any split`,
      ...meta,
      capturedDiff: decomposeDiff,
    };
  }

  // Tests-only fold (step 3 of the chain): fold the split before storing it. If exactly one
  // code piece survives and something was dropped, the task is a normal implement build with
  // that piece. A throw keeps the unfolded split, and the failure is logged to pipeline history.
  let storedSplit = subTasks;
  let foldNote = '';
  try {
    const { pieces, dropped } = foldDraftSplit(subTasks, isVerificationOnlyPiece);
    if (pieces.length === 1 && dropped > 0) {
      const { pipelineDir } = getConfig();
      task.rawText = pieces[0].rawText;
      task.files = pieces[0].files;
      delete task.subTaskProposals;
      logPipelineEvent(pipelineDir, 'split-dropped', { taskId: task.id, reason: 'split dropped: one code piece after folding its tests' });
      // Route: requeue as a normal implement build with the surviving piece (same retry mechanism as the re-scope path).
      task.retryableDraftBlock = true;
      return { succeeded: true, blocked: true, blockedReason: 'Split folded to one code piece after dropping its tests; requeued as a normal implement build', ...meta };
    }
    storedSplit = pieces;
  } catch (e) {
    // Route: the unfolded split is kept, and the reason is written onto implementResponse below so the review pass sees it.
    foldNote = `fold failed, kept unfolded split: ${e.message}`;
    try {
      const { pipelineDir } = getConfig();
      logPipelineEvent(pipelineDir, 'split-fold-failed', { taskId: task.id, reason: foldNote });
    } catch (logErr) {
      console.warn('agentic-draft-common: could not log split-fold-failed', logErr.message);
    }
  }
  task.adhocResolution = resolution;
  task.subTaskProposals = storedSplit;
  task.rawDiff = '';
  // The pieces were written by a pass whose worktree ALREADY HAD the partial edits, so they describe what REMAINS. Dropping the diff left
  // pieces that assume imports/calls no branch contains (PropertyForager HUB0003, 2026-09-20). The diff rides on the task as
  // carriedPartialDiff; queueSubTasks (apply-adhoc-diff.js) hands it to the first piece, whose worktree starts from it.
  if (decomposeDiff) task.carriedPartialDiff = decomposeDiff;
  task.implementResponse = decomposeDiff
    ? `${summary}\n\n(NOTE: an earlier pass made partial edits before this split; they are CARRIED into the first sub-task's worktree, so the sub-tasks describe what REMAINS to be done on top of them, not the whole change.)`
    : summary;
  if (foldNote) task.implementResponse += `\n\n(NOTE: ${foldNote})`;
  return { succeeded: true, blocked: false, ...meta };
}

// The RESOLUTION: needs-human-decision branch -- authoritative BLOCKER-TYPE handling,
// re-run-pattern check, continuation-budget logic, and the clarification fallback --
// extracted verbatim from resolveAgenticDraft (HUB0080 3/3) so every branch is a named,
// independently testable helper. `resolution` is fixed here: the dispatch above only
// routes into this function for that exact verb.
function resolveNeedsHuman(ctx) {
  const { task, result, summary, meta, bestEffortDiff } = ctx;
  const resolution = 'needs-human-decision';
  const capturedDiff = bestEffortDiff();
  const continuations = Number(task.agenticContinuationCount) || 0;

  // Checked first: a premature stop whose forced summary claims there were no tools is often tagged BLOCKER-TYPE: infra-error, which is wrong.
  const prematureStop = detectPrematureStop(ctx, capturedDiff);
  if (prematureStop) return prematureStop;

  // 2026-10-28 (HUB0008-03): prerequisite-stop check. If the model's own text
  // contains a stop instruction (a sentence naming 'needs-clarification' or beginning
  // 'STOP', or a line starting 'PREREQUISITE'), treat it as a prerequisite stop and
  // escalate immediately without retrying. This is checked BEFORE BLOCKER_TYPE_RE so
  // it takes priority -- the model was already telling us the real reason it stopped,
  // we just weren't listening. reject-retry-check.js bounds retries by MAX_LOCAL_REJECT_RETRIES;
  // a prerequisite stop bypasses that entirely because retrying would just reproduce
  // the same stop (the prerequisite hasn't been satisfied).
  // BLOCKER_TYPE_RE is checked before the prerequisite check (it is authoritative).
  // 2026-12-14 (work-queue HUB0001-06): a pass tagged BLOCKER-TYPE: missing-prerequisite (code, a file or an earlier piece the task needs is not on this branch yet) takes
  // the same route, with the model's stated blocker as the reason; it is not an infra-error and carries no infraErrorDetail.
  const taggedType = (BLOCKER_TYPE_RE.exec(summary) || [])[1];
  const prereqStop = taggedType && taggedType.toLowerCase() === 'missing-prerequisite'
    ? statedBlocker(summary)
    : (BLOCKER_TYPE_RE.test(summary) ? null : detectPrerequisiteStop(summary));
  if (prereqStop) {
    task.blockedStage = 'needs-clarification';
    task.blockedReason = prereqStop;
    appendHistoryEvent(task, 'prerequisite-stop', prereqStop);
    return {
      succeeded: true,
      blocked: true,
      blockedStage: 'needs-clarification',
      blockedReason: prereqStop,
      ...meta,
      capturedDiff: undefined,
      needsClarification: true,
    };
  }

  const blockerTypeMatch = BLOCKER_TYPE_RE.exec(summary);
  const blockerType = blockerTypeMatch ? blockerTypeMatch[1].toLowerCase() : null;

  // Authoritative: the model explicitly tagged this BLOCKER-TYPE: budget-exhausted --
  // skip the phrase/structure heuristics below entirely (they exist only as a fallback
  // for a response that, for whatever reason, doesn't carry the tag) and route it as a
  // retryable block regardless of whether partial work landed, since neither of those
  // heuristics' own structural gates (forcedSummary, capturedDiff) are reliable
  // predictors of "did the model mean budget exhaustion" -- the tag itself already says.
  if (blockerType === 'budget-exhausted') {
    // Premature tag: the model said budget-exhausted after using well under the turn cap
    // (e.g. 9 of 35). Such a tag does not spend a continuation.
    const turnsUsedNum = ctx.result && ctx.result.turnsUsed;
    const maxTurnsNum = Number(ctx.maxTurns) || Number(process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE_MAX_TURNS) || 35;
    const { classifyImplementStop } = require('./implement-stop-reason.js');
    const { nextRequeueRecord } = require('./implement-requeue.js');
    // The model said it stopped (endClass 'stop'); the real turn count decides whether that is budget exhaustion.
    const { hasNoTurnCap, stripBudgetClaim } = require('./implement-stop-reason.js');
    const noCap = hasNoTurnCap(ctx.task);
    const stopReason = noCap ? 'uncapped-budget-claim' : classifyImplementStop({ turnsUsed: turnsUsedNum, maxTurns: maxTurnsNum, endClass: 'stop' });
    const premature = !noCap && stopReason !== 'budget-exhausted';
    if (noCap) appendHistoryEvent(task, 'budget-claim-uncapped', `tagged budget-exhausted after ${turnsUsedNum} turns on a run with no turn limit -- not counted as an early stop`);
    if (premature) task.earlyStop = { turnsUsed: turnsUsedNum, maxTurns: maxTurnsNum, reason: stopReason };
    if (premature) {
      task.prematureStopCount = (Number(task.prematureStopCount) || 0) + 1;
      appendHistoryEvent(task, 'premature-budget-stop', `early stop ${task.prematureStopCount}: ${turnsUsedNum} of ${maxTurnsNum} turns, continuation round ${continuations}`);
      if (task.prematureStopCount >= 2) {
        const prematureLimitReason = `Agentic implement pass stopped early a second time (premature-budget-stop: ${turnsUsedNum} of ${maxTurnsNum} turns) -- early stops are capped at 2 and are not requeued again; needs a human`;
        task.blockedStage = 'needs-clarification';
        task.blockedReason = prematureLimitReason;
        return {
          succeeded: true,
          blocked: true,
          blockedStage: 'needs-clarification',
          blockedReason: prematureLimitReason,
          ...meta,
          capturedDiff: undefined,
          needsClarification: true,
        };
      }
    }
    const prematureNote = premature ? ` (stopped early: ${stopReason}, ${turnsUsedNum} of ${maxTurnsNum} turns)` : (noCap ? ` (the run had no turn limit; it stopped after ${turnsUsedNum} turns)` : '');
    if (capturedDiff && continuations < MAX_AGENTIC_CONTINUATIONS) {
      const requeue = nextRequeueRecord({ task: { continuation: continuations }, tag: stopReason, turnsUsed: turnsUsedNum, keepWork: true });
      task.agenticContinuationCount = requeue.count;
      task.agenticContinuationNote = noCap ? stripBudgetClaim(summary) : summary;
      task.priorPartialDiff = capturedDiff;
      task.retryableDraftBlock = true;
      task.isAgenticContinuation = true;
      // Defensive: the premature path never increments the counter (see the !premature guard above),
      // so an unset field would otherwise render as 'continuation undefined/2'. Default to 0 for the
      // display string only -- do NOT write it back onto the task (the premature path must stay
      // increment-free so the tag keeps its 'not counted as a continuation' semantics).
      const displayContinuations = Number(task.agenticContinuationCount) || 0;
      return {
        succeeded: true,
        blocked: true,
        blockedReason: premature ? `Agentic implement pass stopped early -- requeued as continuation ${displayContinuations}/${MAX_AGENTIC_CONTINUATIONS}${prematureNote}` : `Agentic implement pass tagged BLOCKER-TYPE: budget-exhausted with partial work landed -- requeued as continuation ${displayContinuations}/${MAX_AGENTIC_CONTINUATIONS}`,
        ...meta,
        capturedDiff,
      };
    }
    if (premature) {
      // An early stop with no partial work still advances the continuation count (never requeued without it).
      const requeue = nextRequeueRecord({ task: { continuation: continuations }, tag: stopReason, turnsUsed: turnsUsedNum, keepWork: false });
      task.agenticContinuationCount = requeue.count;
      task.retryableDraftBlock = true;
      return {
        succeeded: true,
        blocked: true,
        blockedReason: `Agentic implement pass stopped early (${stopReason}, ${turnsUsedNum} of ${maxTurnsNum} turns) -- requeued as continuation ${requeue.label}`,
        ...meta,
        capturedDiff: undefined,
      };
    }
    if (noCap) {
      // Ordinary retry: no turn-budget flags, and no continuation flag, so the reject-retry cap still ends a task that keeps doing this.
      delete task.isAgenticContinuation;
      delete task.agenticContinuationNote;
      task.retryableDraftBlock = true;
      return {
        succeeded: true,
        blocked: true,
        blockedReason: `Agentic implement pass gave up after ${turnsUsedNum} turns on a run with no turn limit -- requeued for a retry`,
        ...meta,
        capturedDiff: undefined,
      };
    }
    task.turnBudgetExhausted = true;
    task.retryableDraftBlock = true;
    task.turnBudgetExhaustedBefore = true;
    return {
      succeeded: true,
      blocked: true,
      blockedReason: 'Agentic implement pass tagged BLOCKER-TYPE: budget-exhausted -- explicit, not a real design question, requeued for a clean retry',
      ...meta,
      capturedDiff: undefined,
    };
  }

  // Authoritative, exactly like budget-exhausted above: the model explicitly tagged a
  // tool/environment failure (a command that should have worked did not, a file op
  // failed) unrelated to any decision. A transient infra fault is worth a bounded retry,
  // NOT a human hold -- without this it fell through to the needsClarification return
  // below and local-draft.js stamped reason:'design-decision' on it, dead-ending it in
  // queue/needs-clarification/ where nothing retries it (the same pre-fix dead-end
  // budget-exhausted had). Deliberately does NOT set turnBudgetExhausted -- that flag
  // carries "over-explored, edit sooner" grounding + unlocks decompose for a leaf, wrong
  // for an infra fault. reject-retry-check.js bounds it by MAX_LOCAL_REJECT_RETRIES and,
  // on exhaustion, escalates with reason:'infra-error' (not design-decision).
  //
  // 2026-11 (misdirected-task fix): BEFORE treating this as a transient infra error,
  // check whether the agent's own report shows the failure is actually a task-routing
  // problem -- the target code, file, or branch does not exist in the assigned
  // repository. A retry would hit the same wrong checkout or missing branch and fail
  // identically, so the task never progresses. If we detect that signal, reclassify the
  // block as a routing/escalation problem (needs-clarification with a clear reason
  // naming the missing or misdirected target) instead of requeuing. This does NOT
  // remove the infra-error retry path for genuine tool/environment faults -- those keep
  // flowing through unchanged.
  if (blockerType === 'infra-error') {
    const missingTarget = detectMissingTargetReport(summary) || detectMissingTargetReport(lastToolFailureText((result && result.toolCallLog) || []));
    if (missingTarget) {
      task.blockedStage = 'needs-clarification';
      task.blockedReason = `Agentic implement pass tagged BLOCKER-TYPE: infra-error but the agent's own report shows the target is missing or misdirected: ${missingTarget}`;
      appendHistoryEvent(task, 'misdirected-target-detected', { missingTarget });
      return {
        succeeded: true,
        blocked: true,
        blockedStage: 'needs-clarification',
        blockedReason: task.blockedReason,
        ...meta,
        capturedDiff: undefined,
        needsClarification: true,
      };
    }
    // No logged call failed and no missing-target signal matched: the tag is not supported by the logs, so it is not retried as a tool fault. The block is recorded with the pass's final text as the reason, for a person to read. An empty or non-array log keeps the retry path below unchanged.
    const loggedCalls = (result && result.toolCallLog) || [];
    if (Array.isArray(loggedCalls) && loggedCalls.length > 0 && !loggedCalls.some((c) => toolCallFailed(c))) {
      const finalReason = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 600) || 'the pass gave no reason';
      const detail = buildInfraErrorDetail({ toolCallLog: loggedCalls, finalText: summary, lane: null, sandbox: null });
      task.infraErrorDetail = detail;
      delete task.infraErrorRetry;
      delete task.infraErrorBefore;
      task.blockedStage = 'needs-clarification';
      task.blockedReason = `Agentic implement pass tagged BLOCKER-TYPE: infra-error but no tool call failed; its final text: ${finalReason}`;
      appendHistoryEvent(task, 'blocked', `tagged infra-error but no tool call failed -- routed to needs-clarification with the pass's final text -- infraErrorDetail: ${(JSON.stringify(detail) || '').slice(0, 2000)}`);
      return {
        succeeded: true,
        blocked: true,
        blockedStage: 'needs-clarification',
        blockedReason: task.blockedReason,
        ...meta,
        capturedDiff: undefined,
        needsClarification: true,
      };
    }
    // A sandbox spawn failure on the last tool call (the process never ran), with no partial work: requeue it through the same
    // continuation counter, and once that is spent hand it to a person with the stderr attached. No timer or poll is added.
    const infraLog = (result && result.toolCallLog) || [];
    const lastInfraCall = Array.isArray(infraLog) ? infraLog[infraLog.length - 1] : null;
    const lastInfraResult = lastInfraCall && lastInfraCall.result;
    const sandboxSpawnFailed = !capturedDiff && toolCallFailed(lastInfraCall)
      && !!lastInfraResult && typeof lastInfraResult === 'object' && !Array.isArray(lastInfraResult)
      && (lastInfraResult.exitCode === null || /spawnSync .* ETIMEDOUT|\bbwrap\b|\bEAGAIN\b/.test(String(lastInfraResult.stderr || '')));
    if (sandboxSpawnFailed) {
      const sandboxText = (lastToolFailureText(infraLog).trim() || 'the sandbox spawn failed with no stderr text').slice(0, 400);
      if (continuations < MAX_AGENTIC_CONTINUATIONS) {
        task.agenticContinuationCount = continuations + 1;
        task.retryableDraftBlock = true;
        const sandboxRequeue = `Agentic implement pass tagged BLOCKER-TYPE: infra-error -- sandbox spawn failure on the last tool call (${sandboxText.slice(0, 300)}) with no partial work -- requeued as continuation ${task.agenticContinuationCount}/${MAX_AGENTIC_CONTINUATIONS}`;
        appendHistoryEvent(task, 'blocked', sandboxRequeue);
        return { succeeded: true, blocked: true, blockedReason: sandboxRequeue, ...meta, capturedDiff: undefined };
      }
      const sandboxHandoff = `Agentic implement pass tagged BLOCKER-TYPE: infra-error -- sandbox spawn failure on the last tool call, still failing after ${continuations} continuation(s); stderr: ${sandboxText}`;
      task.blockedStage = 'needs-clarification';
      task.blockedReason = sandboxHandoff;
      appendHistoryEvent(task, 'blocked', sandboxHandoff);
      return {
        succeeded: true,
        blocked: true,
        blockedStage: 'needs-clarification',
        blockedReason: sandboxHandoff,
        ...meta,
        capturedDiff: undefined,
        needsClarification: true,
      };
    }
    if (capturedDiff && continuations < MAX_AGENTIC_CONTINUATIONS) {
      task.agenticContinuationCount = continuations + 1;
      task.agenticContinuationNote = summary;
      task.priorPartialDiff = capturedDiff;
      task.retryableDraftBlock = true;
      task.isAgenticContinuation = true;
      const detail = buildInfraErrorDetail({ toolCallLog: (result && result.toolCallLog) || [], finalText: summary, lane: null, sandbox: null });
      task.infraErrorDetail = detail;
      const logLine = `[infra-error] ${task.id}: ${detail.tool || 'null'} -> ${detail.error || detail.note || 'no tool call'}`;
      console.error(logLine);
      appendHistoryEvent(task, 'blocked', `Agentic implement pass tagged BLOCKER-TYPE: infra-error with partial work landed -- requeued as continuation ${task.agenticContinuationCount}/${MAX_AGENTIC_CONTINUATIONS} — infraErrorDetail: ${(JSON.stringify(detail) || '').slice(0, 2000)}`);
      return {
        succeeded: true,
        blocked: true,
        blockedReason: `Agentic implement pass tagged BLOCKER-TYPE: infra-error with partial work landed -- requeued as continuation ${task.agenticContinuationCount}/${MAX_AGENTIC_CONTINUATIONS}`,
        ...meta,
        capturedDiff,
      };
    }
    task.infraErrorRetry = true;
    task.infraErrorBefore = true;
    task.infraErrorNote = summary;
    task.retryableDraftBlock = true;
    const detail = buildInfraErrorDetail({ toolCallLog: (result && result.toolCallLog) || [], finalText: summary, lane: null, sandbox: null });
    task.infraErrorDetail = detail;
    const logLine = `[infra-error] ${task.id}: ${detail.tool || 'null'} -> ${detail.error || detail.note || 'no tool call'}`;
    console.error(logLine);
    // No tool call failed (the last one succeeded): say so, with the pass's own report, instead of calling it a tool/environment failure. The retry is unchanged.
    const noFailure = !detail.toolFailed && detail.note === 'the last tool call succeeded';
    const infraWhat = noFailure
      ? `but no tool call failed (the last, ${detail.tool}, succeeded); its report: ${String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 300)} -- not a design question, requeued for a clean retry`
      : '-- a tool/environment failure, not a design question, requeued for a clean retry';
    appendHistoryEvent(task, 'blocked', `Agentic implement pass tagged BLOCKER-TYPE: infra-error ${infraWhat} — infraErrorDetail: ${(JSON.stringify(detail) || '').slice(0, 2000)}`);
    return {
      succeeded: true,
      blocked: true,
      blockedReason: `Agentic implement pass tagged BLOCKER-TYPE: infra-error ${infraWhat}`,
      ...meta,
      capturedDiff: undefined,
    };
  }

  // Zero edits, empty worktree, forced final turn, and the summary itself says "re-run
  // me / ran out of turns / no design question": this is turn-budget exhaustion on
  // orientation dressed up as a clarification, NOT a real open question. The `!resolution`
  // branch above already treats the identical state (forcedSummary + edits===0 +
  // !capturedDiff) as a clean retryable block; a polite `RESOLUTION: needs-human-decision`
  // on the forced turn must not route it to a human instead. Same three flags, so
  // reject-retry-check.js requeues it (bounded by MAX_LOCAL_REJECT_RETRIES) with the
  // "use the plan, get to edit_file fast, decompose if genuinely too big" grounding,
  // and turnBudgetExhaustedBefore unlocks RESOLUTION: decompose for a leaf that keeps
  // stalling -- instead of dead-ending in needs-clarification/ where nothing retries a
  // reason:'design-decision' hold. Root-caused live via the POST /api/plugins/install
  // task (7137-line app.py, 0 edits across attempts, "No design decisions remain").
  const editCalls = ((result && result.toolCallLog) || [])
    .filter((c) => c && /^(edit_file|write_file)$/.test(c.tool)).length;
  if (result && result.forcedSummary && editCalls === 0 && !capturedDiff
      && RERUN_NOT_A_QUESTION_RE.test(summary)) {
    task.turnBudgetExhausted = true;
    task.retryableDraftBlock = true;
    task.turnBudgetExhaustedBefore = true;
    return {
      succeeded: true,
      blocked: true,
      blockedReason: `Agentic implement pass ended RESOLUTION: needs-human-decision with zero edits and a re-run request -- ${runUncapped(task) ? 'it stopped during orientation' : 'exhausted its turn budget on orientation'}, not a real design question`,
      ...meta,
      capturedDiff: undefined,
    };
  }

  // "Re-run me", not a real question -- see MAX_AGENTIC_CONTINUATIONS. Only when real
  // partial work landed (an empty worktree here is a genuine "I could not even start").
  if (capturedDiff && continuations < MAX_AGENTIC_CONTINUATIONS && RERUN_NOT_A_QUESTION_RE.test(summary)) {
    task.agenticContinuationCount = continuations + 1;
    task.agenticContinuationNote = summary;
    task.priorPartialDiff = capturedDiff;
    task.retryableDraftBlock = true;
    task.isAgenticContinuation = true;
    return {
      succeeded: true,
      blocked: true,
      blockedReason: `Agentic implement pass ${runUncapped(task) ? 'stopped' : 'ran out of turns'} mid-implementation with partial work landed and no real design question -- requeued as continuation ${task.agenticContinuationCount}/${MAX_AGENTIC_CONTINUATIONS}`,
      ...meta,
      capturedDiff,
    };
  }
  task.adhocResolution = resolution;
  task.rawDiff = '';
  task.implementResponse = summary;
  return { succeeded: true, blocked: false, needsClarification: true, ...meta };
}

// Maps a finished agentic result onto `task` (implementResponse, rawDiff, adhocResolution,
// subTaskProposals, needsClarification) and returns a draftTask-shaped verdict. Provider-
// neutral: reads only `result.response` / `result.degenerate` and stages the worktree's
// diff. `retriedForTurnBudget` only tunes the "did not end with RESOLUTION" note.
// In-process in-flight guard (no file locks, no timers). A second call for the same key
// while one is still running returns early instead of re-running the work.
const inFlight = new Set();

function resolveAgenticDraft(task, args = {}) {
  const key = (task && (task.id || task.target)) || null;
  if (key !== null && inFlight.has(key)) {
    return { succeeded: false, blocked: true, blockedReason: `resolveAgenticDraft already in flight for ${key}; duplicate call skipped`, response: '' };
  }
  if (key !== null) inFlight.add(key);
  try {
    return resolveAgenticDraftInner(task, args);
  } finally {
    if (key !== null) inFlight.delete(key);
  }
}

function resolveAgenticDraftInner(task, { result, worktreeDir, modelLabel, retriedForTurnBudget = false, maxTurns = Number(process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE_MAX_TURNS) || 35 }) {
  const summary = (result && result.response) || '';
  // Both cleared on every outcome; set true again below only for the specific
  // draft-stage blocks a redraft could plausibly fix, which reject-retry-check.js then
  // requeues (bounded, with grounding) instead of leaving them to dead-end in blocked/.
  // A stale true from an earlier attempt must not survive a later one.
  //   turnBudgetExhausted  -- ran the whole turn budget, made zero edits, no diff
  //   retryableDraftBlock  -- the broader "adhoc tier-3 block that is redraft-eligible"
  //                           marker (turn-budget exhaustion OR a malformed decompose)
  task.turnBudgetExhausted = false;
  task.retryableDraftBlock = false;
  // premature-stop note from an earlier attempt: reject-retry-check.js already showed and deleted it; never let a stale one pick the next feedback.
  delete task.prematureStopNote;
  // needsClarification from an earlier pass must not survive a later pass either: a clean
  // redraft returns blocked:false, and task-level readers must not still see the old question.
  delete task.needsClarification;
  // draft-attempt-record.js: the caller records this tier's real output, tool activity,
  // and -- on a NON-clean outcome (degenerate / no RESOLUTION line / bad decompose) where
  // resolveAgenticDraft otherwise stages nothing -- whatever the model left in the
  // worktree, so a 20-turn tier-3 run that ends up blocked is no longer a black box.
  // All additive on the returned object; callers read succeeded/blocked/blockedReason/
  // needsClarification exactly as before. bestEffortDiff is best-effort (the worktree is
  // still alive here; cleanup runs in runAgenticDraftInWorktree's outer finally).
  const meta = {
    response: summary,
    toolCallLog: (result && result.toolCallLog) || undefined,
    turnsUsed: result && result.turnsUsed,
  };
  const bestEffortDiff = () => {
    try {
      stageDraftChanges({ worktreeDir, runGit, task });
      // --full-index --binary: see group-b-worktree-diff.js's own note (2026-09-14) --
      // without both flags together, `git apply` refuses a binary patch outright (or
      // fails with "missing binary patch data") if git's own heuristic ever decides a
      // produced file is binary (a literal NUL byte in otherwise-ordinary source content
      // is enough), even though the file itself is perfectly normal text. Costs nothing
      // for the common text-patch case.
      // normalizeDiffOutput (not a bare .trim()): see its own header note -- a bare
      // .trim() strips the trailing blank line a `GIT binary patch` section structurally
      // requires (corrupt binary patch at apply time), and for an ordinary text diff
      // fails to restore the exactly-one trailing newline `git apply` needs (the
      // original 2026-09-08 incident this shared helper exists to fix).
      // git writes the diff to a file: a diff over runGit's 1 MB stdout buffer fails with ENOBUFS.
      const outFile = path.join(os.tmpdir(), `draft-diff-${process.pid}-${Date.now()}-best.patch`);
      return normalizeDiffOutput(captureWorktreeDiff({ worktree: worktreeDir, revArgs: ['--cached', '--full-index', '--binary'], outFile, timeoutMs: GIT_TIMEOUT_MS })) || undefined;
    } catch {
      return undefined;
    }
  };

  // Shared context for the three early-exit helpers (degenerate first, then the two
  // no-resolution paths) -- see resolveDegenerate / resolveNoResolutionForced /
  // resolveNoResolutionUnforced above.
  const ctx = { task, result, worktreeDir, modelLabel, retriedForTurnBudget, summary, meta, bestEffortDiff, maxTurns };

  if (result && result.degenerate) {
    return resolveDegenerate(ctx);
  }

  const resolutionRead = readResolution(summary);
  let resolution = resolutionRead ? resolutionRead.verdict : null;
  if (modelLabel) task.draftModel = modelLabel;
  meta.resolution = resolution || undefined;
  if (resolutionRead && resolutionRead.note) {
    appendHistoryEvent(task, 'advisory', `closing text quotes another RESOLUTION verdict before its own; read as the last one. Earlier line: ${resolutionRead.note}`.slice(0, 600));
  }

  if (!resolution) {
    // Fix (2026-08-31, bra-1788142124203): the run hit its turn cap and even
    // runPlanWithTools' forced final no-tools turn (result.forcedSummary) didn't yield a
    // parseable RESOLUTION. Hard-blocking here throws the whole run away as "cannot
    // determine outcome". Instead hand it to a human as a clarification, carrying the
    // transcript and whatever partial work landed in the worktree -- the same terminal
    // shape a real RESOLUTION: needs-human-decision produces.
    if (result && result.forcedSummary) {
      return resolveNoResolutionForced(ctx);
    }
    return resolveNoResolutionUnforced(ctx);
  }

  if (resolution === 'decompose' && exactPatchOf(task)) {
    // The builder may not cut an exact patch either: refused and counted like the size check's refused split, then asked of the owner.
    const { refuseDecomposeDraft } = require('./lib/draft-context.js');
    const verdict = refuseDecomposeDraft(task, { line: exactPatchOf(task).line });
    if (verdict) return { ...verdict, ...meta };
    task.retryableDraftBlock = true;
    return { succeeded: true, blocked: true, blockedReason: 'The request carries an exact patch: apply it as it is, do not split it', ...meta, capturedDiff: bestEffortDiff() };
  }

  if (resolution === 'decompose') {
    const afterResolution = resolutionRead.tail;
    const subTasks = parseSubTaskProposals(afterResolution);
    const n = subTasks ? subTasks.length : 0;
    // Three sub-branches, extracted verbatim into their own per-case helpers
    // (declared above this function; HUB0080 2/3) so each case is independently
    // testable. `dctx` extends the shared `ctx` with the two values
    // only this branch needs (the zero/one cases never read them).
    const dctx = { ...ctx, subTasks, resolution };
    switch (n) {
      case 0: return resolveDecomposeZero(dctx);
      case 1: return resolveDecomposeOne(dctx);
      default: return resolveDecomposeMany(dctx); // n >= 2
    }
  }

  if (resolution === 'needs-human-decision') {
    return resolveNeedsHuman(ctx);
  }

  // implemented | no-changes-needed -- capture whatever actually landed in the worktree.
  let rawDiff = '';
  try {
    // stageDraftChanges: stages everything, then unstages side-effect files (lockfiles, node_modules...) a
    // sandbox `npm install` may have rewritten -- see src/lib/draft-side-effects.js.
    const { excluded, savedTestRuns = [] } = stageDraftChanges({ worktreeDir, runGit, task });
    if (excluded.length) appendHistoryEvent(task, 'advisory', `excluded side-effect file(s) from the captured diff: ${excluded.join(', ')}`);
    for (const name of savedTestRuns) appendHistoryEvent(task, 'advisory', `left out of the diff: ${name} (saved test run)`);
    // --full-index --binary: see group-b-worktree-diff.js's own note (2026-09-14).
    // git writes the diff to a file: a diff over runGit's 1 MB stdout buffer failed with ENOBUFS on every attempt.
    const outFile = path.join(os.tmpdir(), `draft-diff-${process.pid}-${Date.now()}.patch`);
    rawDiff = captureWorktreeDiff({ worktree: worktreeDir, revArgs: ['--cached', '--full-index', '--binary'], outFile, timeoutMs: GIT_TIMEOUT_MS });
  } catch (e) {
    return { succeeded: false, reason: `could not capture git diff from the worktree: ${e.message}`, ...meta };
  }

  // normalizeDiffOutput, not a bare .trim() -- see group-b-worktree-diff.js's own header
  // note (2026-09-14): a bare .trim() corrupts a `GIT binary patch` section's
  // structurally-required trailing blank line.
  const trimmedDiff = normalizeDiffOutput(rawDiff);

  // Is the diff actually the change the task asked for, or a token gesture (an ADR instead
  // of the code, an unrequested delete, a file the task explicitly forbids)? A "valid diff
  // that applies cleanly" is not the same as "the implementation". See adhoc-diff-sanity.js
  // -- root-caused via three needs-clarification tasks that each burned their retry budget
  // getting a doc / stub / off-limits diff rejected in review.
  // A build that captured a real change but closed with no-changes-needed is judged by its
  // change, not thrown away: the closing word contradicts the work folder. Reclassify it to
  // implemented so it goes through the same checks as any implemented change, and record it.
  if (resolution === 'no-changes-needed' && trimmedDiff) {
    appendHistoryEvent(task, 'advisory', 'closing text said RESOLUTION: no-changes-needed but a non-empty change was captured; treated as implemented and judged by that change');
    resolution = 'implemented';
    meta.resolution = resolution;
  }

  if (resolution === 'implemented' && trimmedDiff) {
    // Did the diff remove / rename a name the tree still uses? Runs before the substance gate: it is the cheaper, more specific
    // finding (it names the file and line of the missed use). A second block on the SAME names downgrades to an advisory so a
    // false positive can never strand the task. See src/lib/leftover-references.js.
    const leftover = checkLeftoverReferences({
      diff: trimmedDiff,
      grepBase: makeGrepBase(runGit, worktreeDir),
      priorNames: task.leftoverRefBlocked,
    });
    if (leftover.action === 'advisory') {
      appendHistoryEvent(task, 'advisory', leftover.advisoryText);
      delete task.leftoverRefBlocked;
    } else if (leftover.action === 'block') {
      task.retryableDraftBlock = true;
      task.leftoverRefBlocked = leftover.names;
      task.adhocDiffSubstanceFeedback = leftover.retryFeedback;
      return {
        succeeded: true,
        blocked: true,
        blockedReason: `Agentic implement pass produced a diff that is not a real implementation -- ${leftover.reason}`,
        ...meta,
        capturedDiff: trimmedDiff,
      };
    }
    // Test-framework gate (lib/test-framework.js): a NEW test file must use a framework its package can run. Same shape and safety net as the leftover-
    // reference gate above: a retryable block with the exact fix, and the same files blocked twice downgrade to an advisory.
    try {
      const tfw = require('./lib/test-framework.js');
      const tfMode = tfw.gateMode();
      if (tfMode !== 'off') {
        const { files, packageText } = tfw.inspectDiff(trimmedDiff);
        const tfFlags = files.length ? tfw.checkNewTestFiles({ repoRoot: worktreeDir, files, packageText }) : [];
        if (tfFlags.length) {
          const names = tfFlags.map((f) => f.file).sort();
          const repeat = Array.isArray(task.testFrameworkBlocked) && task.testFrameworkBlocked.join('|') === names.join('|');
          const feedback = tfw.feedbackFor(tfFlags);
          if (tfMode === 'advisory' || repeat) {
            appendHistoryEvent(task, 'advisory', `test-framework gate (${repeat ? 'same files blocked before, not blocking again' : 'advisory mode'}): ${feedback}`.slice(0, 600));
            delete task.testFrameworkBlocked;
          } else {
            task.retryableDraftBlock = true;
            task.testFrameworkBlocked = names;
            task.adhocDiffSubstanceFeedback = `Your diff adds a test file that can never run. ${feedback}`;
            return {
              succeeded: true,
              blocked: true,
              blockedReason: `Agentic implement pass produced a diff that is not a real implementation -- test framework not usable: ${feedback}`.slice(0, 700),
              ...meta,
              capturedDiff: trimmedDiff,
            };
          }
        }
      }
    } catch (err) { console.warn('[agentic-draft] test-framework gate failed (advisory):', (err && err.message) || err); }

    const substance = adhocDiffSubstanceProblem(task, trimmedDiff, summary);
    if (substance) {
      task.retryableDraftBlock = true;
      task.adhocDiffSubstanceFeedback = substance.retryFeedback;
      return {
        succeeded: true,
        blocked: true,
        blockedReason: `Agentic implement pass produced a diff that is not a real implementation -- ${substance.reason}`,
        ...meta,
        capturedDiff: trimmedDiff,
      };
    }
  } else if (resolution === 'implemented') {
    // "implemented" with nothing changed in the worktree: review refuses it for certain (review-task.js emptyAdhocDraftReason), but only after the whole wait there.
    // Send it back now, with the reason, so the next pass writes the change (2026-12-26: two critical drafts sat in review with a summary and no diff).
    const reason = 'the closing text says implemented, but the worktree holds no change';
    task.retryableDraftBlock = true;
    task.adhocDiffSubstanceFeedback = 'Your last pass said RESOLUTION: implemented, but no file in the worktree differed from the base branch, so there was nothing to review. '
      + 'Make the change in the worktree itself (not in a copy elsewhere), do not commit or stash it, and check that `git status --short` lists your files before you finish.';
    return {
      succeeded: true,
      blocked: true,
      blockedReason: `Agentic implement pass produced no diff -- ${reason}`,
      ...meta,
    };
  } else if (resolution === 'no-changes-needed') {
    // Sibling of the check above: an empty diff sailed past adhocDiffSubstanceProblem
    // entirely (it early-returns on an empty diff) with zero verification, landing only on
    // an LLM review round-trip -- root-caused 2026-09-04 via a corpus of 96 historically-
    // stuck adhoc tasks, ~43% of which show exactly this shape (a false "already covered"/
    // refusal claim). See adhoc-diff-sanity.js.
    const claim = adhocNoChangesClaimProblem(task, summary);
    if (claim) {
      task.retryableDraftBlock = true;
      task.adhocNoChangesClaimFeedback = claim.retryFeedback;
      // First refusal is a signal the task may be too broad for one pass -- mark the
      // re-issue as a decompose directive (mirroring the negation of isLeafTask in
      // local-agentic-write-draft.js) UNLESS this is already a confirmed-atomic leaf
      // (decomposed from a parent or rescoped from a decompose), which must implement.
      if (!hasDecomposeContext(task)) {
        task.decomposeDirective = true;
      }
      return {
        succeeded: true,
        blocked: true,
        blockedReason: `Agentic implement pass resolved no-changes-needed but ${claim.reason}`,
        decomposeDirective: true,
        ...meta,
        capturedDiff: trimmedDiff || undefined,
      };
    }
  }

  task.adhocResolution = resolution;
  require('./first-build.js').setDraftDiff(task, trimmedDiff);
  // The captured diff is cumulative (the worktree started with the prior partial diff applied), so it now carries that work.
  delete task.priorPartialDiff;
  delete task.carriedPartialDiff;
  task.implementResponse = task.rawDiff
    ? `${summary}\n\n=== DIFF ===\n${task.rawDiff}`
    : summary;
  // Component 2: pull the "Acceptance:" block the write prompt asked for (present only when
  // the task had acceptanceCriteria) into a structured field the review gate reads.
  if (resolution === 'implemented' && Array.isArray(task.acceptanceCriteria) && task.acceptanceCriteria.length) {
    try {
      task.acceptanceResults = require('./acceptance-criteria.js').parseAcceptanceBlock(summary);
    } catch { /* non-fatal */ }
  }
  if (resolution === 'implemented') {
    fileSelfDeclaredPartialScopeFollowUp(task, summary);
  }
  return { succeeded: true, blocked: false, ...meta };
}

const PRIOR_INVESTIGATION_RESPONSE_CAP = 1500;

// Build a compact "here is what a read-only investigation already found" map from a
// multi-turn read-only pass's transcript, for forwarding into a later write-capable
// prompt. Moved here 2026-09-06 from the deleted local-agentic-draft.js (adhoc's own
// tier-2 read-only pass) when that tier was removed from the adhoc ladder (see
// local-draft.js's draftAdhocBranch header for why) -- orient-pass.js's own read-only
// investigation (component 3, unrelated to the adhoc tier ladder) still needs this, so
// it moved to this shared module instead of being deleted with its original caller.
// Deliberately does NOT use draft-attempt-record.js's summariseToolCalls() -- that strips
// every arg VALUE (paths, queries), which is exactly what the downstream write prompt
// needs here. Returns '' when there is nothing worth carrying.
function summariseInvestigation(responseText, toolCallLog) {
  const log = Array.isArray(toolCallLog) ? toolCallLog : [];
  const trimmed = (responseText || '').trim();
  if (log.length === 0 && trimmed.length < 200) return '';

  const filesRead = [];
  const grepsWithHits = [];
  const grepsEmpty = [];
  const toolErrors = [];
  for (const entry of log) {
    if (!entry || !entry.tool) continue;
    const args = entry.args || {};
    const res = entry.result;
    const errored = !!(res && typeof res === 'object' && res.error);
    if (entry.tool === 'read_file') {
      const p = args.path || (res && res.path);
      if (!p) continue;
      if (errored) toolErrors.push(`read_file ${p}: ${String(res.error).slice(0, 120)}`);
      else if (!filesRead.includes(p)) filesRead.push(p);
    } else if (entry.tool === 'grep_codebase') {
      const q = args.query != null ? String(args.query) : '';
      const label = `"${q}"${args.dir ? ` in ${args.dir}` : ''}`;
      const hits = Array.isArray(res) ? res.length : 0;
      if (hits > 0) {
        if (!grepsWithHits.some((g) => g.startsWith(label))) grepsWithHits.push(`${label} -> ${hits} hit(s)`);
      } else if (!errored && !grepsEmpty.includes(label)) {
        grepsEmpty.push(label);
      }
    }
  }

  const lines = [];
  if (trimmed) {
    lines.push('What the read-only pass concluded (it did NOT reach a RESOLUTION):');
    lines.push(trimmed.length > PRIOR_INVESTIGATION_RESPONSE_CAP
      ? `${trimmed.slice(0, PRIOR_INVESTIGATION_RESPONSE_CAP)}\n...[truncated]`
      : trimmed);
    lines.push('');
  }
  if (filesRead.length) lines.push(`Files already read: ${filesRead.join(', ')}`);
  if (grepsWithHits.length) lines.push(`Searches that found something: ${grepsWithHits.join('; ')}`);
  if (grepsEmpty.length) lines.push(`Searches that returned NOTHING (do not repeat these): ${grepsEmpty.join('; ')}`);
  if (toolErrors.length) lines.push(`Tool errors it hit: ${toolErrors.join('; ')}`);

  return lines.join('\n').trim();
}

module.exports = {
  resolveNeedsHuman,
  GIT_ENV, GIT_TIMEOUT_MS, runGit, priorRejectionBlock, groundedOnlyBlock,
  RESOLUTION_RE, readResolution, parseSubTaskProposals, formatSubTaskProposalsForReview, parseClarificationOptions, extractFirstJsonArray,
  agenticWorktreePaths, prepareAdhocWorktree, cleanupAdhocWorktree, applyPartialDiff, applyPartialDiffWithReconcile,
  runAgenticDraftInWorktree, resolveAgenticDraft,
  summariseInvestigation,
  BLOCKER_TYPE_RE,
  SELF_DECLARED_PARTIAL_SCOPE_RE, fileSelfDeclaredPartialScopeFollowUp,
  detectPrerequisiteStop,
  detectMissingTargetReport,
  buildInfraErrorDetail,
  lastToolFailureText,
  toolCallFailed,
  MISSING_TARGET_SIGNALS,
  detectPrematureStop, NO_TOOLS_CLAIM_RE,
  BUILD_CHOICE_RE, askBackAllowed, buildChoiceNote,
  resolveDraftBase,
};
