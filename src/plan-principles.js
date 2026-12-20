'use strict';

// FF-2: every code-change plan answers the plan question of each principle that applies.
// Reads the principles skill (the field parser is FF-1's src/principles.js), builds the short
// prompt block, parses the plan's '## Principles' section and runs the one send-back.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadPrinciples } = require('./principles.js');
const { detectInPlan, checkP5 } = require('./visible-state-detector.js');
const { parseCriteriaBlock } = require('./acceptance-criteria.js');

const MISSING_REASON = 'missing Principles section';
const P5_REASON = 'missing P-5 visibility answer';
const SKILL_REL = path.join('skills', 'principles', 'SKILL.md');

// A heading, bold or bare line that opens one principle: '## P-1 Title', '**P-2: Title**'.
const ENTRY_RE = /^\s*(?:#{1,6}\s*)?(?:\*\*)?(P-\d+)\b(?:\*\*)?\s*[.:)\u2013\u2014-]*\s*(.*)$/;

function candidatePaths(repoRoot, env, homeDir) {
  if (env.AGENT_MANAGER_PRINCIPLES_PATH) return [env.AGENT_MANAGER_PRINCIPLES_PATH];
  const out = [];
  for (const root of [repoRoot, path.join(__dirname, '..')]) {
    if (!root) continue;
    out.push(path.join(root, '.claude', SKILL_REL), path.join(root, 'docs', 'agents', SKILL_REL));
  }
  out.push(path.join(homeDir, '.claude', SKILL_REL));
  return out;
}

// { principles: [{id, title, planQuestion}], draftNote }. Entries without a plan question are left out.
function parsePrinciplesFile(text) {
  const body = String(text || '').replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---\n/, '');
  const entries = [];
  let current = null;
  for (const line of body.split('\n')) {
    const m = line.match(ENTRY_RE);
    if (m) {
      current = { id: m[1], title: m[2].replace(/\*\*/g, '').trim(), lines: [] };
      entries.push(current);
    } else if (/^#{1,2}\s/.test(line)) {
      current = null;
    } else if (current) {
      current.lines.push(line);
    }
  }
  const principles = [];
  for (const e of entries) {
    const planQuestion = loadPrinciples(e.lines.join('\n').replace(/\*\*/g, ''))['Plan question'];
    if (planQuestion && !principles.some((p) => p.id === e.id)) principles.push({ id: e.id, title: e.title, planQuestion });
  }
  const draftNote = body.split(/\n\s*\n/)
    .map((p) => p.split('\n').filter((l) => !/^\s*#/.test(l)).join(' ').trim())
    .filter((p) => /\bDRAFT\b/.test(p))
    .join(' ')
    .slice(0, 400);
  return { principles, draftNote };
}

// Never throws. { principles, draftNote, path } or { principles: [], problem }.
// AGENT_MANAGER_PRINCIPLES=false turns the whole check off (returns null).
function readPrinciples({ repoRoot, env = process.env, homeDir = os.homedir() } = {}) {
  if (env.AGENT_MANAGER_PRINCIPLES === 'false') return null;
  const tried = candidatePaths(repoRoot, env, homeDir);
  const file = tried.find((p) => fs.existsSync(p));
  if (!file) return { principles: [], problem: `no principles skill file (looked in ${tried.join(', ')})` };
  try {
    const parsed = parsePrinciplesFile(fs.readFileSync(file, 'utf8'));
    if (!parsed.principles.length) return { principles: [], problem: `${file} has no 'P-n' entry with a 'Plan question:' line` };
    return { ...parsed, path: file };
  } catch (err) {
    return { principles: [], problem: `${file} could not be read: ${err.message}` };
  }
}

function buildPrinciplesPromptBlock({ principles, draftNote }) {
  return [
    'PRINCIPLES (numbered rules from the repository owner).',
    ...(draftNote ? [draftNote] : []),
    ...principles.map((p) => `${p.id} ${p.title} -- ${p.planQuestion}`),
    '',
    'REQUIRED: your plan must contain this section, placed before any CRITERIA: block:',
    '## Principles',
    'P-n: <one-line answer to that plan question>   (one line for each principle that applies to this task)',
    'not applicable: P-a, P-b   (one line naming all the others)',
    ...(principles.some((p) => p.id === 'P-5')
      ? ["If the plan adds new state a person would ask about (a state file, a ledger or jsonl, a queue folder, a record field holding a status, count or timestamp), the P-5 line must read 'P-5: shows in <tab, card or strip line, one column at 375 px>' or 'P-5: no person would ask: <reason>'."]
      : []),
    'Name only the principles above. Do not copy their text into the plan, however large the plan is.',
  ].join('\n');
}

// Line range [start, end) of the Principles section, or null.
function sectionRange(lines) {
  const start = lines.findIndex((l) => /^\s*(?:#{1,6}\s*)?(?:\*\*)?Principles(?:\*\*)?\s*:?\s*(?:\*\*)?\s*$/i.test(l));
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !/^\s*#{1,6}\s|^\s*(?:\*\*)?(?:CRITERIA|SIDE-FINDING)\b/.test(lines[end])) end += 1;
  return [start, end];
}

// { found, principles: [{id, answer}] }. A section with only 'not applicable:' is found with [].
function parsePrinciplesSection(planText, knownIds) {
  const lines = String(planText || '').split('\n');
  const range = sectionRange(lines);
  if (!range) return { found: false, principles: [] };
  const known = knownIds ? new Set(knownIds) : null;
  const principles = [];
  let notApplicable = false;
  for (const raw of lines.slice(range[0] + 1, range[1])) {
    const line = raw.replace(/\*\*|`/g, '').replace(/^\s*[-*]\s+/, '').trim();
    if (/^not applicable\s*:.*P-\d+/i.test(line)) { notApplicable = true; continue; }
    const m = line.match(/^(P-\d+)\s*:\s*(.+)$/);
    if (!m || (known && !known.has(m[1])) || principles.some((p) => p.id === m[1])) continue;
    principles.push({ id: m[1], answer: m[2].trim() });
  }
  return { found: principles.length > 0 || notApplicable, principles };
}

// The plan without its Principles section, for checks that read the plan's steps and file targets.
function stripPrinciplesSection(planText) {
  const lines = String(planText || '').split('\n');
  const range = sectionRange(lines);
  if (!range) return String(planText || '');
  lines.splice(range[0], range[1] - range[0]);
  return lines.join('\n');
}

// problem.planText: the first plan was finished and only lacks the section, so ask for the section alone. Rewriting the whole plan is what
// came back as a stub with no section; enforcePrinciples appends a section-only answer to the plan.
function sendBackPrompt(planPrompt, problem) {
  if (problem && problem.reason === MISSING_REASON && problem.planText) {
    return `${planPrompt}\n\nThis is your plan for this task:\n\n${problem.planText}\n\nIt was sent back: ${MISSING_REASON}. Do not write the plan again. Answer with ONLY the '## Principles' section described above, starting with the line '## Principles'.`;
  }
  if (problem && problem.reason !== MISSING_REASON) {
    return `${planPrompt}\n\nYour previous plan was sent back: ${problem.reason}. ${problem.detail} Write the whole plan again, including the '## Principles' section described above.`;
  }
  return `${planPrompt}\n\nYour previous plan was sent back: ${MISSING_REASON}. Write the whole plan again, including the '## Principles' section described above.`;
}

// null, or { reason, detail } when the plan's Principles section is missing or its P-5 answer fails.
// The P-5 check runs only when the loaded skill file has a P-5 entry.
function planProblem(planText, ids, parsed) {
  if (!parsed.found) return { reason: MISSING_REASON, detail: MISSING_REASON };
  if (ids.includes('P-5')) {
    const p5 = parsed.principles.find((p) => p.id === 'P-5');
    const r = checkP5(detectInPlan(stripPrinciplesSection(planText)), p5 && p5.answer);
    if (!r.ok) return { reason: P5_REASON, detail: r.message };
  }
  return null;
}

// Would the gate accept this plan as it stands? True when the check is off or has no principles to hold a plan to.
function passesGate(planText, { repoRoot } = {}) {
  const read = readPrinciples({ repoRoot });
  if (!read || !read.principles.length) return true;
  const ids = read.principles.map((p) => p.id);
  return !planProblem(planText, ids, parsePrinciplesSection(planText, ids));
}

// Appends the block to a plan prompt. loaded is null when this plan is not checked.
function preparePlanPrompt(task, planPrompt, { applies, repoRoot, appendHistoryEvent }) {
  const read = applies ? readPrinciples({ repoRoot }) : null;
  if (read && read.problem) appendHistoryEvent(task, 'advisory', `principles not checked: ${read.problem}`.slice(0, 400));
  if (!read || !read.principles.length) return { loaded: null, prompt: planPrompt };
  return { loaded: read, prompt: `${planPrompt}\n\n${buildPrinciplesPromptBlock(read)}` };
}

// The gate on an accepted plan roll. `replan()` is the one send-back: it returns the second
// roll's { response, degenerate }. Stores task.plan.principles on success. After two misses it
// stamps task.needsClarification and returns { needsClarification: true }.
// task.principlesSendBack survives a killed worker, so a restart cannot grant a second send-back.
async function enforcePrinciples(task, { loaded, planText, replan, appendHistoryEvent, isThin = () => false }) {
  const ids = loaded.principles.map((p) => p.id);
  let parsed = parsePrinciplesSection(planText, ids);
  let problem = planProblem(planText, ids, parsed);
  let replacement = null;
  if (problem && !task.principlesSendBack) {
    task.principlesSendBack = true;
    appendHistoryEvent(task, 'plan-rejected', problem.reason);
    const finished = problem.reason === MISSING_REASON && !isThin(planText) && parseCriteriaBlock(planText).length > 0;
    const second = await replan(finished ? { ...problem, planText } : problem);
    if (second && !second.degenerate) {
      const text = second.response;
      const secondParsed = parsePrinciplesSection(text, ids);
      let candidate = text;
      if (secondParsed.found && isThin(text) && !isThin(planText)) {
        // A second answer that is little more than the section must not replace a real first plan.
        const lines = text.split('\n');
        candidate = `${stripPrinciplesSection(planText)}\n\n${lines.slice(...sectionRange(lines)).join('\n')}`;
      }
      const candidateParsed = parsePrinciplesSection(candidate, ids);
      const candidateProblem = planProblem(candidate, ids, candidateParsed);
      if (!candidateProblem) {
        parsed = candidateParsed;
        problem = null;
        replacement = candidate;
      } else if (candidateParsed.found || problem.reason === MISSING_REASON) {
        problem = candidateProblem;
      }
    }
  }
  delete task.principlesSendBack;
  if (problem) {
    const openQuestions = problem.reason === MISSING_REASON
      ? `${MISSING_REASON}: the planner was sent the plan back once and the next plan still had no '## Principles' section. Answer here to have it planned again.`
      : `${problem.reason}: the planner was sent the plan back once and the next plan still failed. ${problem.detail} Answer here to have it planned again.`;
    task.needsClarification = { reason: problem.reason, openQuestions };
    appendHistoryEvent(task, 'needs-clarification', problem.reason);
    return { needsClarification: true };
  }
  task.plan = { ...(task.plan || {}), principles: parsed.principles };
  return { needsClarification: false, replacement };
}

module.exports = {
  MISSING_REASON, parsePrinciplesFile, readPrinciples, buildPrinciplesPromptBlock,
  parsePrinciplesSection, stripPrinciplesSection, preparePlanPrompt, sendBackPrompt, enforcePrinciples, passesGate,
};
