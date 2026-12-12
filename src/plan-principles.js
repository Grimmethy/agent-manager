'use strict';

// FF-2: every code-change plan answers the plan question of each principle that applies.
// Reads the principles skill (the field parser is FF-1's src/principles.js), builds the short
// prompt block, parses the plan's '## Principles' section and runs the one send-back.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadPrinciples } = require('./principles.js');

const MISSING_REASON = 'missing Principles section';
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

function sendBackPrompt(planPrompt) {
  return `${planPrompt}\n\nYour previous plan was sent back: ${MISSING_REASON}. Write the whole plan again, including the '## Principles' section described above.`;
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
  let replacement = null;
  if (!parsed.found && !task.principlesSendBack) {
    task.principlesSendBack = true;
    appendHistoryEvent(task, 'plan-rejected', MISSING_REASON);
    const second = await replan();
    if (second && !second.degenerate) {
      parsed = parsePrinciplesSection(second.response, ids);
      if (parsed.found) {
        // A second answer that is little more than the section must not replace a real first plan.
        const lines = second.response.split('\n');
        replacement = isThin(second.response) && !isThin(planText)
          ? `${planText}\n\n${lines.slice(...sectionRange(lines)).join('\n')}`
          : second.response;
      }
    }
  }
  delete task.principlesSendBack;
  if (!parsed.found) {
    task.needsClarification = {
      reason: MISSING_REASON,
      openQuestions: `${MISSING_REASON}: the planner was sent the plan back once and the next plan still had no '## Principles' section. Answer here to have it planned again.`,
    };
    appendHistoryEvent(task, 'needs-clarification', MISSING_REASON);
    return { needsClarification: true };
  }
  task.plan = { ...(task.plan || {}), principles: parsed.principles };
  return { needsClarification: false, replacement };
}

module.exports = {
  MISSING_REASON, parsePrinciplesFile, readPrinciples, buildPrinciplesPromptBlock,
  parsePrinciplesSection, stripPrinciplesSection, preparePlanPrompt, sendBackPrompt, enforcePrinciples,
};
