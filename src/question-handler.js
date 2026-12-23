'use strict';

// The manager worker (Feature Forge 'Questions and work go up a chain...', owner 2026-12-20). A lane that claims a question runs this instead of
// drafting a diff: one claim, one question, one model call with the holder's role page, one decision, recorded with question.decide on the claimed
// record (answerQuestion and passUp refuse a record a lane holds). local-worker.sh then places the record with `question.js settle`.
//
// The model call goes through the lane's own provider (local by default). A bad reply throws and changes nothing, so the worker's normal
// draft-failure accounting applies and a stuck question ends in blocked/, where the question list shows the reason.
//
// Who may deliver an answer:
//   a manager below the CEO   delivered only for a trusted kind on a question no fixed kind sends to the owner (FF-8); every other answer goes up to the CEO as a suggestion
//   the CEO                   delivered
//   an owner-only kind        goes one step up, whatever the reply says to do (the kinds are src/chain.json): a manager's reaches the CEO, the CEO's reaches the owner
//
// Role page: <QUESTION_ROLE_SKILLS_DIR>/<role>/SKILL.md, else ~/.claude/skills/<role>/SKILL.md.
// Beside the holder's page the prompt carries the whole principles page (every question), and the Developer page when a developer's question
// is held by the dev-manager or the ceo, so a question a principle settles is answered and not passed up (owner 2026-12-20).

const fs = require('fs');
const path = require('path');
const { registerTaskSource } = require('./task-source-registry.js');
const { registerScriptHandler } = require('./script-handler-registry.js');
const { appendHistoryEvent } = require('./task-history.js');
const { readChain, nextHolder, isOwnerOnly } = require('./chain.js');
const questions = require('./question.js');
const { KINDS, NEVER_AUTO, classifyQuestion } = require('./grill/question-kinds.js');
const { isTrusted, recordCheck } = require('./question-trust.js');

const OWNER = 'owner';
const OTHER_KIND = 'other';
const PRINCIPLES_ROLE = 'principles';
const DEVELOPER_ROLE = 'developer';
const DEVELOPER_HOLDERS = ['dev-manager', 'ceo'];
// The kinds a manager's answer may settle once trusted (FF-8): the question kinds that never need the owner. Computed, not typed.
const TRUSTABLE = KINDS.filter((k) => !NEVER_AUTO.has(k));

function rolePageOf(role, env = process.env) {
  const set = String(env.QUESTION_ROLE_SKILLS_DIR || '').trim();
  const dir = set || (env.HOME ? path.join(env.HOME, '.claude', 'skills') : '');
  if (!dir) throw new Error('question worker: no role page folder (set QUESTION_ROLE_SKILLS_DIR or HOME)');
  return path.join(dir, role, 'SKILL.md');
}

// A missing page is an error: a manager answering without its page would be answering from nothing.
function readRolePage(role, env = process.env) {
  const page = fs.readFileSync(rolePageOf(role, env), 'utf8');
  if (role !== 'ceo') return page;
  // The ceo page is long; the CEO worker already picks the sections it decides by. Required here, not at the top: concern-handler loads this file.
  return require('./concern-handler.js').skillSections(page) || page;
}

// The pages that go beside the holder's own: [{ title, text }]. A missing page is an error, as for the holder's page.
function referencePages(q, env = process.env) {
  const pages = [{ title: 'THE PRINCIPLES (cite the P-number)', text: readRolePage(PRINCIPLES_ROLE, env) }];
  if (q.fromRole === DEVELOPER_ROLE && DEVELOPER_HOLDERS.includes(q.holder)) {
    pages.push({ title: 'THE DEVELOPER PAGE (what a developer decides and brings up)', text: readRolePage(DEVELOPER_ROLE, env) });
  }
  return pages;
}

function buildPrompt(task, page, references = [], checkAsked = false) {
  const q = task.question;
  const trail = q.passes.map((p) => `- ${p.from} passed it to ${p.to}: ${p.reason}${p.recommendation ? `\n  Suggested answer: ${p.recommendation}` : ''}`);
  return [
    `You are the ${q.holder}. Answer ONE question, or pass it up. Do not do the work it is about.`,
    '',
    '=== YOUR ROLE PAGE ===',
    page,
    '',
    ...references.flatMap((r) => [`=== ${r.title} ===`, r.text, '']),
    '=== PAST ANSWERS ===',
    '(no saved answers yet)',
    '',
    `=== THE QUESTION, from a ${q.fromRole} ===`,
    `Title: ${task.title}`,
    task.promptContext.rawText,
    '',
    '=== WHAT HAS HAPPENED TO IT ===',
    trail.length ? trail.join('\n') : '(nothing yet)',
    '',
    '=== REPLY ===',
    `First give "kind": one of ${readChain().ownerOnlyKinds.join(', ')}, one of ${TRUSTABLE.join(', ')}, or ${OTHER_KIND}. Kinds from the first list are for the owner to decide. A kind from the second list is settled by a manager only once the CEO has trusted it. ${OTHER_KIND} is never settled by a manager.`,
    'Then choose exactly one "action":',
    '- "answer": give "answer" (what the asker should do) and "basis" (the rule, past answer or fact in the text above that settles it; when a principle settles it, start the basis with its number, for example P-2).',
    '- "up": nothing in the pages above settles it. Give "reason" and "recommendation" (the answer you would give).',
    'When a principle or an earlier decision above settles the question, ANSWER it and cite it. Pass it up only when nothing above settles it.',
    'If a suggested answer is above, confirm it by answering with it, or correct it by answering differently.',
    'Use only facts written above. Do not invent numbers, dates, names or rules.',
    ...(checkAsked ? ['The suggested answer above has a trusted kind. Also give "check": "confirmed" when it was right as it stands, or "corrected" when your answer differs in what the asker should do.'] : []),
    'Reply with ONE JSON object and nothing else: {"kind": "...", "action": "...", "answer": "...", "basis": "...", "reason": "...", "recommendation": "..."' + (checkAsked ? ', "check": "..."' : '') + '}',
  ].join('\n');
}

const text = (value) => (typeof value === 'string' ? value.trim() : '');

function need(decision, field) {
  if (!text(decision[field])) throw new Error(`question worker: the reply has no "${field}"`);
  return text(decision[field]);
}

// Does the CEO's reply have to say whether the manager's suggestion was right? Yes when the last pass is a suggestion of a trusted kind.
function asksCheck(q) {
  const last = q.passes[q.passes.length - 1];
  return q.holder === 'ceo' && Boolean(last) && TRUSTABLE.includes(last.kind);
}

function checkOf(reply) {
  const check = text(reply.check);
  if (check !== 'confirmed' && check !== 'corrected') throw new Error('question worker: the reply has no "check" of confirmed or corrected');
  return check;
}

// The checked reply: { kind, action, answer, basis } or { kind, action, reason, recommendation }, each with "check" when asked. Throws on anything else.
function parseReply(response, checkAsked = false) {
  const s = String(response || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('question worker: the reply held no JSON object');
  const reply = JSON.parse(s.slice(start, end + 1));
  const kind = need(reply, 'kind');
  if (kind !== OTHER_KIND && !isOwnerOnly(kind) && !TRUSTABLE.includes(kind)) throw new Error(`question worker: unknown kind "${kind}"`);
  const action = need(reply, 'action');
  const check = checkAsked ? checkOf(reply) : undefined;
  if (action === 'answer') return { kind, action, answer: need(reply, 'answer'), basis: need(reply, 'basis'), check };
  if (action === 'up') return { kind, action, reason: need(reply, 'reason'), recommendation: need(reply, 'recommendation'), check };
  throw new Error(`question worker: unknown action "${action}" (one of answer, up)`);
}

// A manager's answer is delivered only when its kind is trusted (FF-7 count) and the question itself is of a kind that never needs the owner.
// A basis alone never delivers: any reply can claim one.
function settlesByTrust(task, reply) {
  if (!TRUSTABLE.includes(reply.kind)) return false;
  if (NEVER_AUTO.has(classifyQuestion(`${task.title} ${task.promptContext.rawText}`))) return false;
  return isTrusted(reply.kind);
}

// Records a checked reply on the claimed record. Returns 'answered', 'suggested' or 'passed-up'.
function record(task, reply, label) {
  const holder = task.question.holder;
  const by = `${holder} (${label})`;
  const suggestion = reply.action === 'answer' ? reply.answer : reply.recommendation;
  const up = (reason, kind) => questions.decide(task, { action: 'up', reason, recommendation: suggestion, kind }, { by });
  if (isOwnerOnly(reply.kind)) {
    // One step up, recorded: a dev-manager's reply reaches the CEO, a CEO's reply reaches the owner.
    up(`only the owner decides this kind: ${reply.kind}`);
    return 'passed-up';
  }
  if (reply.action === 'up') {
    up(reply.reason);
    return 'passed-up';
  }
  if (nextHolder(holder) !== OWNER) {
    if (settlesByTrust(task, reply)) {
      questions.decide(task, { action: 'answer', answer: reply.answer }, { by });
      appendHistoryEvent(task, 'question-basis', reply.basis.slice(0, 200));
      return 'answered';
    }
    up(`suggested answer for checking (basis: ${reply.basis})`, reply.kind);
    return 'suggested';
  }
  questions.decide(task, { action: 'answer', answer: reply.answer }, { by });
  appendHistoryEvent(task, 'question-basis', reply.basis.slice(0, 200));
  if (asksCheck(task.question)) {
    // The CEO confirmed or corrected a manager's suggestion of a trusted kind: one clean check, or a reset, for that kind.
    recordCheck(task.question.passes[task.question.passes.length - 1].kind, reply.check === 'confirmed');
  }
  return 'answered';
}

async function handleQuestion(task, ctx = {}) {
  if (!questions.isQuestion(task)) throw new Error('question worker: not a question record');
  const q = task.question;
  // Nothing for a lane to decide (answered or the owner's while the claim was on its way): settle puts it back where it belongs.
  if (q.state === 'answered' || q.holder === OWNER) {
    return { outcome: 'nothing-to-do', summary: `${q.state}, held by ${q.holder}`, detail: { state: q.state, holder: q.holder } };
  }
  const env = ctx.env || process.env;
  const page = readRolePage(q.holder, env);
  const references = referencePages(q, env);
  const provider = ctx.provider || require('./model-provider.js').providerFor(task);
  const label = ctx.label || require('./model-provider.js').labelFor(task);
  const response = await provider.call({ prompt: buildPrompt(task, page, references, asksCheck(q)), think: true, temperature: 0.2, source: questions.SOURCE }, 1);
  const holder = q.holder;
  const outcome = record(task, parseReply(response && response.response, asksCheck(q)), label);
  return {
    outcome,
    summary: `${holder} ${outcome}: ${task.title}`.slice(0, 300),
    detail: { state: task.question.state, holder: task.question.holder },
  };
}

// No generator: questions are filed by a chat or a task, never invented by the pipeline.
registerTaskSource(questions.SOURCE, { priority: 10, next: () => null, reportClass: 'benefit' });
registerScriptHandler(questions.SOURCE, handleQuestion);

module.exports = { handleQuestion, buildPrompt, parseReply, rolePageOf, referencePages };
