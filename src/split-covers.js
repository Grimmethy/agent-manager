'use strict';

// Which of a task's acceptance lines each step of its split covers (owner 2026-12-15, row 9 piece 2 of 3). A split cut by code layer can pass
// review while no step puts a line of the parent's acceptance in front of a person. The plan's UNITS block says per step which lines it must meet
// (`Covers: 1, 3`, parsed by plan-units.js into unit.covers); this module lines that up against the parent's lines. Pure: no model, no files.
// Piece 2 only reports it (split-coverage-judging-route.js puts it in the review prompt); sending a split back for a gap is piece 3.

const { normalizeList, parseCriteriaBlock } = require('./acceptance-criteria.js');

// Appended to the request's text by the answer route: a person's decision, or a chat's answer to a technical question.
const DECISION_MARKS = ['HUMAN DESIGN DECISION', 'ANSWER FROM A CHAT ('];

// True when the request carries a recorded owner decision: it may have moved a deliverable out of the task, so only the reviewer can say what is a gap.
function decisionRecorded(task) {
  const pc = (task && task.promptContext) || {};
  return DECISION_MARKS.some((mark) => String(pc.rawText || pc.body || '').includes(mark));
}

// The parent's acceptance lines as the planner numbered them: the task's own acceptanceCriteria, else the plan's CRITERIA block. The same
// readers resolveAcceptanceCriteria uses, without its filters, so `Covers: 3` means the third line the planner wrote.
function parentCriteria(task) {
  const pc = (task && task.promptContext) || {};
  if (pc.acceptanceCriteria != null) {
    const own = normalizeList(pc.acceptanceCriteria);
    if (own.length) return own;
  }
  return parseCriteriaBlock(task && (task.planResponse || task.lastGoodPlan));
}

function proposalsOf(task) {
  let list = task && task.subTaskProposals;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch (_) { return []; }
  }
  return Array.isArray(list) ? list.filter((p) => p && typeof p === 'object') : [];
}

// task -> null when there is nothing to line up (no parent lines, fewer than two steps, or no step says what it covers: an older plan),
// else { lines: [{ n, text, steps: [step numbers from 1] }], uncovered: [{ n, text }], unknown: [{ step, n }] }.
function splitCoverage(task) {
  const criteria = parentCriteria(task);
  const steps = proposalsOf(task);
  if (!criteria.length || steps.length < 2 || !steps.some((s) => Array.isArray(s.covers))) return null;
  const lines = criteria.map((text, i) => ({ n: i + 1, text, steps: [] }));
  const unknown = [];
  steps.forEach((s, i) => {
    for (const n of Array.isArray(s.covers) ? s.covers : []) {
      if (lines[n - 1]) lines[n - 1].steps.push(i + 1);
      else unknown.push({ step: i + 1, n });
    }
  });
  return { lines, uncovered: lines.filter((l) => !l.steps.length).map(({ n, text }) => ({ n, text })), unknown };
}

// The review prompt's part for a split proposal: every parent line with the steps that cover it, the gaps named. [] when splitCoverage is null.
function coverageReportLines(task, decisionRecorded) {
  const cov = splitCoverage(task);
  if (!cov) return [];
  const out = ['', '--- PARENT ACCEPTANCE LINES AND THE STEPS THAT COVER THEM (read from the Covers: line of each step by the pipeline, not judged by a model) ---'];
  for (const l of cov.lines) out.push(`${l.n}. ${l.text} -> ${l.steps.length ? `step ${l.steps.join(', ')}` : 'NOT COVERED BY ANY STEP'}`);
  for (const u of cov.unknown) out.push(`Step ${u.step} says it covers line ${u.n}, which the parent does not have.`);
  if (cov.uncovered.length) {
    out.push(`COVERAGE GAP: ${cov.uncovered.map((u) => `line ${u.n}`).join(', ')} ${cov.uncovered.length === 1 ? 'is' : 'are'} covered by no step, so nothing makes ${cov.uncovered.length === 1 ? 'it' : 'them'} work where a person sees it.`
      + (decisionRecorded ? ' A recorded HUMAN DESIGN DECISION or ANSWER FROM A CHAT in the request may have moved a line out of this task: such a line is not a gap.' : ' Weigh it with the coverage test above.'));
  }
  return out;
}

// The reason a split is sent back (piece 3), or null: the split is a decompose whose steps say what they cover, a parent line is covered by none,
// and the request carries no recorded decision. A plan without Covers lines, and a request with a decision, are left to the reviewer.
function uncoveredBlockReason(task) {
  if (!task || task.adhocResolution !== 'decompose' || decisionRecorded(task)) return null;
  const cov = splitCoverage(task);
  if (!cov || !cov.uncovered.length) return null;
  const lines = cov.uncovered.map((u) => `${u.n}. ${u.text}`).join(' | ');
  return `Deterministic gate: split-covers -- ${cov.uncovered.length === 1 ? 'this acceptance line of the parent task is' : 'these acceptance lines of the parent task are'} covered by no step (no step's Covers: line names ${cov.uncovered.length === 1 ? 'it' : 'them'}): ${lines}. A split by code layer can pass every step and still leave a line nothing puts in front of a person. Redo the split: give each parent line to the step that makes it work where a person sees it, and name it on that step's Covers: line. No local-model review call spent.`;
}

module.exports = { parentCriteria, splitCoverage, coverageReportLines, decisionRecorded, uncoveredBlockReason };
