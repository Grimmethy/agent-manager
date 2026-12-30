'use strict';

// The CEO worker (CEO Concerns, owner 2026-12-14: "the CEO is just another minion"). A lane that claims a concern runs this instead of drafting
// a diff: one model call with the ceo skill as its instructions, one decision, applied by concern.js. The call goes through the lane's own
// provider (local by default). A bad answer throws, so the worker's normal draft-failure accounting applies and a stuck concern ends in
// blocked/, where the Concerns page shows it.

const fs = require('fs');
const path = require('path');
const { registerTaskSource } = require('./task-source-registry.js');
const { registerScriptHandler } = require('./script-handler-registry.js');
const concerns = require('./concern.js');

// Same order as agent-manager-pipeline-ops feature-score.js: CEO_SKILL_PATH, else the installed ceo skill.
function skillPathOf(env = process.env) {
  if (String(env.CEO_SKILL_PATH || '').trim()) return env.CEO_SKILL_PATH.trim();
  return env.HOME ? path.join(env.HOME, '.claude', 'skills', 'ceo', 'SKILL.md') : '';
}

// The sections the CEO decides by. The rest of the skill is history and ranking detail.
function skillSections(markdown) {
  const wanted = ['## Purpose', '## Goals', '## How the owner decides'];
  return markdown.split(/\n(?=## )/).filter((part) => wanted.some((h) => part.startsWith(h))).join('\n');
}

function buildPrompt(task, skill, roleList) {
  const c = task.concern;
  const history = c.log.map((e) => `- ${e.at} ${e.by}: ${e.action} ${e.role || ''} ${e.reason || e.note || ''}${e.needs ? ` (needs: ${e.needs})` : ''}`).join('\n');
  return [
    'You are the CEO. Decide what happens to ONE concern. Do not solve it yourself.',
    '',
    '=== HOW YOU DECIDE ===',
    skill,
    '',
    '=== ROLES ===',
    roleList.filter((r) => r.id !== 'ceo').map((r) => `- ${r.id}: ${r.label}`).join('\n'),
    '',
    '=== THE CONCERN ===',
    `Title: ${task.title}`,
    task.promptContext.rawText,
    '',
    '=== WHAT HAS HAPPENED TO IT ===',
    history || '(nothing yet)',
    '',
    '=== ANSWER ===',
    'Choose exactly one:',
    '- "hand": one role should work it next. Give "role" (an id above) and "reason".',
    '- "break": it is several separate things. Give "pieces": [{"title","body"}]; each body stands on its own.',
    '- "ask": it needs the owner (money, anything outward-facing, a delete, or a product choice). Give the question in "reason".',
    '- "refile": not now. Give "reason" and "needs" (what would have to change). Do not make a habit of this.',
    '- "drop": not worth doing. Give "reason".',
    'Use only facts written in the concern. Do not invent numbers, dates or names.',
    'Reply with ONE JSON object and nothing else: {"action": "...", "role": "...", "reason": "...", "needs": "...", "pieces": []}',
  ].join('\n');
}

function parseDecision(response) {
  const s = String(response || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('the CEO answer held no JSON object');
  return JSON.parse(s.slice(start, end + 1));
}

async function handleConcern(task, ctx = {}) {
  const env = ctx.env || process.env;
  const skillFile = skillPathOf(env);
  const skill = skillSections(fs.readFileSync(skillFile, 'utf8'));
  const provider = ctx.provider || require('./model-provider.js').providerFor(task);
  const label = ctx.label || require('./model-provider.js').labelFor(task);
  const prompt = buildPrompt(task, skill, concerns.roles(env));
  const reply = await provider.call({ prompt, think: true, temperature: 0.2, source: concerns.SOURCE }, 1);
  const decision = parseDecision(reply && reply.response);
  if (decision.action === 'note') throw new Error('the CEO answered "note", which decides nothing');
  concerns.decide(task, decision, { by: `ceo (${label})`, env });
  return {
    outcome: decision.action,
    summary: `${decision.action}${decision.role ? ` to ${decision.role}` : ''}: ${decision.reason || `${(decision.pieces || []).length} pieces`}`.slice(0, 300),
    detail: { state: task.concern.state, role: task.concern.role },
  };
}

// No generator: concerns are filed by a person or by a break, never invented by the pipeline.
registerTaskSource(concerns.SOURCE, { priority: 10, next: () => null, reportClass: 'benefit' });
registerScriptHandler(concerns.SOURCE, handleConcern);

require('./question-handler.js'); // the manager worker: registers the 'role_question' source the same way

// Offers a handed concern to the worker for its role. workers maps a role id to a function(concern). With a worker it runs and the hand is consumed.
// With none, or when the worker throws, the concern waits for its role: state 'waiting', waitingSince set, and a history entry says why.
function takeHand(concern, role, workers = {}) {
  const note = (action, text) => {
    if (!Array.isArray(concern.log)) concern.log = [];
    concern.log.push({ at: new Date().toISOString(), by: 'takeHand', action, role, note: text });
  };
  const worker = workers ? workers[role] : undefined;
  if (typeof worker !== 'function') {
    concern.state = 'waiting';
    concern.waitingSince = new Date().toISOString();
    note('waiting', `no worker for role ${role}`);
    return { consumed: false };
  }
  try {
    worker(concern);
    return { consumed: true };
  } catch (e) {
    concern.state = 'waiting';
    concern.waitingSince = new Date().toISOString();
    note('hand-failed', `the ${role} worker threw: ${e && e.message ? e.message : String(e)}`);
    return { consumed: false };
  }
}

module.exports = { handleConcern, buildPrompt, parseDecision, skillSections, takeHand };
