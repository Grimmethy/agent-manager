'use strict';

// Swap point for "how does review-task.js judge a decompose/candidate-split proposal's
// COVERAGE of the original request" (S5c of the hub-tasks extraction, 2026-09-25) -- the
// part S3-a's narrowed scope explicitly deferred (S3-a only extracted the DETECTION
// predicate, hub-review-detection.js's isDecomposeOrSplitProposal; this is the judging
// TEXT injected into the review prompt once a proposal is detected).
//
// Same "default IS the real behavior, always installed" shape as hub-apply-routing.js
// (S2) and apply-branch-prep-route.js (S5b) -- every candidate-split review needs SOME
// coverage judgment, so there is no "unregistered" state.
//
// Moved verbatim from buildVerdictPrompt's inline logic. This is genuinely delicate,
// incident-hardened prompt wording (see the exact incident dates preserved in comments
// below) -- an override must reproduce the same judgments, not just the same shape.
//
// NOTE (found while extracting, not fixed -- a pre-existing behavior, not a regression):
// coverageGuidance/completenessQuestion below key off task.candidateSplitProposals
// specifically, NOT the broader isDecomposeOrSplitProposal predicate hub-review-
// detection.js uses -- so a plain adhoc `RESOLUTION: decompose` (subTaskProposals, no
// candidateSplitProposals) gets the ORIGINAL-REQUEST injection (originalAskInjectionLines
// uses the broader predicate) but neither the specific coverage-judging instruction text
// nor the split-specific completeness question; it falls through to the generic
// real-complete-code question instead. Whether that's intentional or a real gap is a
// separate question from this extraction, which preserves it exactly as found.

// originalAskInjectionLines: lines 372-389's inline logic. isSplitProposal is passed in
// (already resolved via hub-review-detection.js) rather than re-detected here, so this
// module stays a pure "given the detection result, build the text" concern.
const { coverageReportLines, decisionRecorded } = require('./split-covers.js');
const DECISION_MARK = 'HUMAN DESIGN DECISION';
const DECISION_KEEP_CHARS = 4000;

// The original request, then (when the steps say which parent acceptance lines they cover) the lines against the steps that cover them.
function originalAskInjectionLines(task, isSplitProposal) {
  const ask = originalAskLines(task, isSplitProposal);
  if (!isSplitProposal) return ask;
  return [...ask, ...coverageReportLines(task, decisionRecorded(task))];
}

// Some sources keep the request in other fields (an imported item: itemTitle, itemRationale; a digest: items). Without this the
// reviewer is asked whether the split covers a request it was never shown, and guesses one from the plan (2026-12-29).
function requestFromFields(pc) {
  const out = [];
  if (pc.itemTitle) out.push(`Item: ${pc.itemTitle}`);
  if (pc.itemRationale) out.push(`Why it was asked for: ${pc.itemRationale}`);
  if (pc.itemTitle && pc.itemFiles) out.push(`Files of the source project it comes from (not files of this repo): ${[].concat(pc.itemFiles).join(', ')}`);
  if (Array.isArray(pc.items)) pc.items.forEach((item, i) => out.push(`${i + 1}. ${typeof item === 'string' ? item : JSON.stringify(item)}`));
  // A discovery task has no request text at all: what it asks is what its prompt template asks (src/prompts.js).
  if (!out.length && pc.communityName && Array.isArray(pc.files)) {
    out.push(pc.projectName
      ? `Read one community of files (${pc.communityName}) of the external project ${pc.projectName} and record what in them is worth using, adapting or ignoring in this project.`
      : `Find real architectural friction in one community of files (${pc.communityName}) of this project.`);
    out.push(`Files of that community: ${pc.files.map((f) => (f && f.path) || f).join(', ')}`);
  }
  return out.join('\n');
}

// A requeue note or a clarification answer written into an empty rawText is not the request: body and the item fields come first.
const NOTES_ONLY = /^\s*(NOTE \(|HUMAN DESIGN DECISION \(|ANSWER FROM A CHAT \(|--- REQUEUE FEEDBACK \(|\[Discussed )/;
function requestText(pc) {
  const own = pc.rawText || pc.body;
  if (own && !NOTES_ONLY.test(String(own))) return own;
  const fields = [own !== pc.body && pc.body, requestFromFields(pc)].filter(Boolean).join('\n');
  if (!(fields && own)) return fields || own || '';
  const room = Math.max(2000, 7900 - String(own).length); // the cut at 8000 characters below takes the end: a long request is cut here, so the note stays whole
  return `${fields.length > room ? `${fields.slice(0, room)}\n...[truncated]` : fields}\n\n${own}`;
}

function originalAskLines(task, isSplitProposal) {
  const pc = task.promptContext;
  const originalAsk = pc && requestText(pc);
  if (!(isSplitProposal && originalAsk)) return [];
  const text = String(originalAsk);
  // The answer route appends 'HUMAN DESIGN DECISION (...)' blocks to the END of the text (src/chat-task-requeue.js). A long request cut at 8000 characters would lose
  // exactly the part that narrows the scope, so the request is cut and the decision blocks are kept whole (up to DECISION_KEEP_CHARS).
  const at = [DECISION_MARK, 'ANSWER FROM A CHAT ('].map((mark) => text.indexOf(mark)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? -1;
  if (at < 0) {
    return [
      '',
      '--- ORIGINAL REQUEST (full text -- the sub-tasks below must TOGETHER cover every concrete deliverable named here) ---',
      text.length > 8000 ? `${text.slice(0, 8000)}\n...[truncated]` : text,
    ];
  }
  const ask = text.slice(0, at);
  const decisions = text.slice(at, at + DECISION_KEEP_CHARS);
  const room = Math.max(2000, 8000 - decisions.length);
  return [
    '',
    '--- ORIGINAL REQUEST (full text -- the sub-tasks below must TOGETHER cover every concrete deliverable named here, as narrowed by the recorded decision at its end) ---',
    `${ask.length > room ? `${ask.slice(0, room)}\n...[truncated]\n\n` : ask}${decisions}`,
    'RECORDED DECISION RULE: a HUMAN DESIGN DECISION (or an ANSWER FROM A CHAT) above that moves a deliverable out of this task (to another repository, task or later piece) REPLACES the original request for that deliverable. That deliverable is NOT required from any sub-task, and a sub-task that builds it is outside the scope of this task. Judge coverage against the original request as narrowed by the decision.',
  ];
}

// coverageGuidanceOverride: lines 445-451's inline logic. Returns the override guidance
// text for a hub-routed candidate split, or null when the caller should fall back to the
// source's own registered reviewGuidance (a candidate split's carve-out is more specific
// than any source-level guidance, so it always wins when present).
function coverageGuidanceOverride(task) {
  if (!task.candidateSplitProposals) return null;
  // 2026-08-26, root-caused live via arch-review-ac-4 -- see prompts.js's
  // candidateSplitInstructions and local-draft.js's parseCandidateSplit for the full
  // incident/design. A split proposal deliberately has no diff, and the generic
  // "does it contain real, complete code" completeness question would reject every
  // correct split on sight for exactly that reason.
  return 'This candidate-fulfillment drafter judged the original candidate too large/risky to implement safely in one atomic JSON edit, and produced a JSON array of smaller sub-candidates instead of a diff -- there is deliberately no code or diff here, and that is NOT a reason to reject. Judge ONLY the actual SPLIT in the IMPLEMENT draft below. COVERAGE IS THE MAIN TEST: enumerate every concrete deliverable in the ORIGINAL REQUEST shown above; for each, point at the sub-candidate that delivers it. REJECT if any named deliverable -- especially the core change, not just peripheral pieces -- is left uncovered by every sub-candidate. Then: is each sub-candidate concrete, independently implementable as a single small edit on its own (not still vague, not itself obviously too large)? Does each have a real title/problem/solution, not a placeholder or a bare reference back to the original candidate? Reject if a requirement was dropped, a sub-candidate is too vague/large to actually help, or a sub-candidate is not genuinely well-formed -- never merely because no code was written, and never because splitting wasn\'t strictly necessary (that\'s a judgment call the drafter is allowed to make conservatively).';
}

// completenessQuestionOverride: lines 463-466's inline ternary. Returns the override
// completeness question for a hub-routed candidate split, or null when the caller should
// fall back to the source's own registered reviewCompletenessQuestion (or the generic
// "real, complete code" default).
function completenessQuestionOverride(task) {
  if (!task.candidateSplitProposals) return null;
  // "real, complete code" directly contradicts the split carve-out above, whose whole
  // point is that no code was written yet.
  return 'Does it contain a well-formed JSON array of sub-candidates, each with a real title/problem/solution, that together cover the original candidate with nothing dropped?';
}

const DEFAULT_SPLIT_COVERAGE_JUDGING = {
  originalAskInjectionLines,
  coverageGuidanceOverride,
  completenessQuestionOverride,
};

let current = DEFAULT_SPLIT_COVERAGE_JUDGING;

function getSplitCoverageJudging() {
  return current;
}

// A single swap point, not a registry -- same discipline as every other S1-S5b hook.
// Passing no argument (or a falsy value) restores the default; used by tests to reset
// state between runs since this module is a singleton for the life of the process.
function setSplitCoverageJudging(impl) {
  current = impl || DEFAULT_SPLIT_COVERAGE_JUDGING;
}

module.exports = {
  originalAskInjectionLines,
  coverageGuidanceOverride,
  completenessQuestionOverride,
  DEFAULT_SPLIT_COVERAGE_JUDGING,
  getSplitCoverageJudging,
  setSplitCoverageJudging,
};
