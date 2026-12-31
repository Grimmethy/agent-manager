'use strict';

// Questions that go up the chain (Feature Forge 'Questions and work go up a chain...', owner 2026-12-20). A question is a queue record
// (source 'role_question'). This file is the only writer of a question's state. A person or a chat uses the CLI; the manager worker
// (question-handler.js) uses decide() on the record a lane claimed and local-worker.sh then runs `settle`.
//
// Record:
//   id, domain/source 'role_question', title, promptContext.rawText (the question), humanQueued, createdAt, status, history
//   question: {
//     fromRole, chatId ('' for a background task), filedAt,
//     holder  who has it now,  since  when that holder got it,
//     state   'waiting' | 'answered' | 'closed',
//     passes  [{ at, by, from, to, reason, recommendation, kind? }],  kind only on a suggested answer (its question-kinds kind); older entries have none
//     answer  null | { text, by, at }
//     closed  when the owner closed it without an answer (a test or a duplicate), or by 'claim-check' when a stalled task moved on before a lane read it: { reason, by, at }
//     stalledTask  only on a stalled-task question: { id, project, stage, reason, critical, folder?, lastHistoryAt? } (folder and lastHistoryAt: the task when asked)
//     held  only while waiting, when the reader could not run (question-fault.js): { kind: 'call' | 'project', cause, at, detail?, concern? }; no lane claims it
//     delivery  only when answered and chatId is set: { state: 'pending' | 'delivered' | 'failed' | 'closed', at, attempts, reason }
//   }
//
// Where a record lives:
//   waiting, held by a role, and a worker is registered for 'role_question'   queue/pending/    (a lane can claim it, one question per claim)
//   waiting, held by the owner, or no worker registered yet                   queue/questions/  (no lane claims it)
//   answered or closed                                                        queue/done/       (stays on disk)
// A node is never lent a question (node-claim.js, node-stamp-task.js): its answer would stay on the node.
// The second condition matters: a record in pending/ whose source has no script worker would be drafted by a lane as a code change.
// `release` moves the held records to pending/ once the worker exists.
//
// The manager worker is question-handler.js; local-worker.sh runs `release` once when a lane starts.
//
// CLI (JSON on stdout): node question.js file '<json>' | list | answer '<json>' | up '<json>' | close '<json>' | release | settle <record file>
//   file {fromRole, chatId, title, body, entry}   answer {id, by, answer}   up {id, by, reason, recommendation}   close {id, by, reason}
// The pipeline dir is AGENT_MANAGER_PIPELINE_DIR, else this checkout.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { appendHistoryEvent } = require('./task-history.js');
const { writeJsonAtomicSync } = require('./atomic-write.js');
const { nextHolder, holderFor, hasManagerLine, isOwnerOnly, readChain, roleOf } = require('./chain.js');
const { KINDS: KNOWN_KINDS, classifyQuestion } = require('./grill/question-kinds.js');
const concerns = require('./concern.js');
const notify = require('./question-notify.js');
const manager = require('./manager-report.js');
const { saveAnswer } = require('./question-answers.js');

const SOURCE = 'role_question';
const PREFIX = 'question-';
const OWNER = 'owner';
const OPEN_DIRS = ['pending', 'questions', 'blocked', 'done'];
const PERSON_MOVABLE = ['pending', 'questions', 'blocked', 'done'];
// FF-46: the folders a task record can sit in. worklogs/ and node-packages/ hold same-named files that are not task records, so they are not listed.
const TASK_DIRS = ['adhoc', 'pending', 'review', 'approved', 'blocked', 'needs-clarification', 'coordinating', 'done'];
function laneFolders(queue) {
  try {
    return fs.readdirSync(path.join(queue, 'drafting'));
  } catch (e) {
    return [];
  }
}

const text = (value) => (typeof value === 'string' ? value.trim() : '');

function need(value, what) {
  if (!text(value)) throw new Error(`question: ${what} is required`);
  return text(value);
}

function defaultPipelineDir(env = process.env) {
  return env.AGENT_MANAGER_PIPELINE_DIR || path.join(__dirname, '..');
}

function isQuestion(record) {
  return Boolean(record) && record.source === SOURCE && Boolean(record.question);
}

// Is a script worker registered for role_question? concern-handler.js is where the task sources load the lane workers that draft no diff.
function workerRegistered() {
  try {
    require('./concern-handler.js');
    return require('./script-handler-registry.js').getScriptHandler(SOURCE) !== undefined;
  } catch (e) {
    console.error(`question: could not load the lane workers, holding the question: ${e && e.message ? e.message : e}`);
    return false;
  }
}

function laneMayClaim(question, opts = {}) {
  if (question.state !== 'waiting' || question.holder === OWNER || question.held) return false;
  return (opts.workerRegistered || workerRegistered)();
}

function dirFor(question, opts = {}) {
  if (question.state === 'answered' || question.state === 'closed') return 'done';
  return laneMayClaim(question, opts) ? 'pending' : 'questions';
}

// Applies one decision to the record in memory. Throws, and changes nothing, on a decision that is not valid.
// decision: { action: 'answer', answer } | { action: 'up', reason, recommendation? } | { action: 'close', reason } (the owner only)
function decide(record, decision, { by, now = new Date().toISOString() } = {}) {
  if (!isQuestion(record)) throw new Error('question: not a question record');
  const q = record.question;
  if (q.state === 'answered') throw new Error('question: already answered');
  if (q.state === 'closed') throw new Error('question: already closed');
  const who = need(by, 'by');
  const action = text(decision && decision.action);
  const held = q.held;
  if (action === 'answer') {
    const answer = need(decision.answer, 'answer');
    if (q.holder === OWNER && who !== OWNER) throw new Error('question: the owner holds it, only the owner answers');
    q.answer = { text: answer, by: who, at: now };
    q.state = 'answered';
    record.status = 'answered';
    appendHistoryEvent(record, 'question-answered', `${who}: ${answer}`.slice(0, 200));
  } else if (action === 'up') {
    const reason = need(decision.reason, 'reason');
    const to = nextHolder(q.holder);
    if (!to) throw new Error('question: the owner holds it, there is nobody above');
    const pass = { at: now, by: who, from: q.holder, to, reason, recommendation: text(decision.recommendation) };
    if (text(decision.kind)) pass.kind = text(decision.kind);
    q.passes.push(pass);
    q.holder = to;
    q.since = now;
    appendHistoryEvent(record, 'question-passed-up', `${who} to ${to}: ${reason}`.slice(0, 200));
  } else if (action === 'close') {
    if (who !== OWNER) throw new Error('question: only the owner closes a question');
    const reason = need(decision.reason, 'reason');
    q.closed = { reason, by: who, at: now };
    q.state = 'closed';
    record.status = 'closed';
    appendHistoryEvent(record, 'question-closed', `${who}: ${reason}`.slice(0, 200));
  } else {
    throw new Error(`question: unknown action "${action}" (one of answer, up, close)`);
  }
  if (held) delete q.held; // decided, so nothing waits on the cause any more
  return record;
}

// The stages that mean a stalled task moved on after its question was asked (owner 2026-12-24).
// 'needs-clarification-resolved' is how the dashboard records an answered task that went back to the queue.
const MOVED_ON_STAGES = ['requeued', 'needs-clarification-resolved', 'amended', 'answered', 'claimed', 'review', 'approved'];
const MOVED_ON_BY = 'claim-check';

const timeOf = (value) => {
  const t = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(t) ? t : null;
};

// The snapshot fields kept on stalledTask: folder (a queue folder name) and lastHistoryAt (an ISO time, or null for a task with no dated history).
// A field that is not of that shape is left out, so an old-shape caller writes the record it wrote before.
function snapshotOf({ folder, lastHistoryAt } = {}) {
  const out = {};
  if (typeof folder === 'string' && folder.trim()) out.folder = folder.trim();
  if (lastHistoryAt === null || timeOf(lastHistoryAt) !== null) out.lastHistoryAt = lastHistoryAt;
  return out;
}

// Plain code, no model: has the stalled task moved on since its question was asked? loc is the task's record now, as queue-owner find gives it
// ({ data, state }). Returns { moved: true, folder } or { moved: false, why }. A question with no snapshot (filed before the fields existed)
// or a record that cannot be read is never moved on: it is answered as before.
function stalledTaskMovedOn(stalledTask, loc) {
  const st = stalledTask && typeof stalledTask === 'object' ? stalledTask : null;
  if (!st || typeof st.folder !== 'string' || !st.folder || !('lastHistoryAt' in st)) return { moved: false, why: 'no snapshot on the question' };
  const asked = st.lastHistoryAt === null ? null : timeOf(st.lastHistoryAt);
  if (st.lastHistoryAt !== null && asked === null) return { moved: false, why: 'the snapshot time cannot be read' };
  if (!loc || !loc.data || typeof loc.data !== 'object' || typeof loc.state !== 'string' || !loc.state) return { moved: false, why: 'the task record cannot be read' };
  const folder = loc.state;
  // Newer than the snapshot; with no dated history at the asking, every dated entry is newer. An entry whose time cannot be read is ignored.
  const newer = (at) => {
    const t = timeOf(at);
    return t !== null && (asked === null || t > asked);
  };
  const history = Array.isArray(loc.data.history) ? loc.data.history : [];
  if (folder === 'archived') return { moved: true, folder };
  if (newer(loc.data.mergedAt) || history.some((e) => e && e.stage === 'merged' && newer(e.at))) return { moved: true, folder };
  if (history.some((e) => e && MOVED_ON_STAGES.includes(e.stage) && newer(e.at))) return { moved: true, folder };
  return { moved: false, why: 'the task stands where it stood' };
}

// Closes, in memory, a stalled-task question whose task moved on, at the claim and before any model call. Not the owner's close: it goes to
// nobody (no pass up, no answer, nothing delivered) and settle puts it in done/. Throws, changing nothing, on a question that is not waiting.
function closeMovedOn(record, { folder, now = new Date().toISOString() } = {}) {
  if (!isQuestion(record)) throw new Error('question: not a question record');
  const q = record.question;
  if (q.state !== 'waiting') throw new Error(`question: not waiting (${q.state})`);
  if (!q.stalledTask) throw new Error('question: not a stalled-task question');
  const reason = `the task moved on: ${need(folder, 'folder')}`;
  q.closed = { reason, by: MOVED_ON_BY, at: now };
  q.state = 'closed';
  record.status = 'closed';
  appendHistoryEvent(record, 'question-closed', `${MOVED_ON_BY}: ${reason}`.slice(0, 200));
  return record;
}

// Closes, in memory, a waiting question whose task has ended (src/question-settled.js). Like closeMovedOn: nothing is answered or delivered.
function closeEnded(record, { how, now = new Date().toISOString() } = {}) {
  if (!isQuestion(record)) throw new Error('question: not a question record');
  const q = record.question;
  if (q.state !== 'waiting') throw new Error(`question: not waiting (${q.state})`);
  const reason = `the task ended: ${need(how, 'how')}`;
  q.closed = { reason, by: MOVED_ON_BY, at: now };
  q.state = 'closed';
  record.status = 'closed';
  appendHistoryEvent(record, 'question-closed', `${MOVED_ON_BY}: ${reason}`.slice(0, 200));
  return record;
}

function recordPath(pipelineDir, dir, id) {
  return path.join(pipelineDir, 'queue', dir, `${id}.json`);
}

// { record } or { error }. A file that is gone (a lane just moved it) gives neither.
function readRecord(file) {
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isQuestion(record) ? { record } : { error: 'not a question record' };
  } catch (e) {
    return e.code === 'ENOENT' ? {} : { error: e.message };
  }
}

// Writes the record where its state says, then makes its dispatch entry match. The one place a question is saved after a change.
function place(pipelineDir, record, fromFile, opts = {}) {
  const queue = concerns.dispatch(opts, 'question');
  const dir = dirFor(record.question, opts);
  const target = recordPath(pipelineDir, dir, record.id);
  const q = record.question;
  if (q.state === 'answered' && q.chatId && !q.delivery) q.delivery = { state: 'pending', at: new Date().toISOString(), attempts: 0, reason: '' };
  writeJsonAtomicSync(target, record);
  if (fromFile && path.resolve(fromFile) !== path.resolve(target)) fs.rmSync(fromFile, { force: true });
  // Remove and add again, so a passed-up question goes to the back of the queue. A dispatch problem never undoes what is on disk.
  try {
    queue.remove(record.id);
    if (dir === 'pending') queue.add(record, pipelineDir);
  } catch (e) {
    console.error(`question: the dispatch queue was not updated for ${record.id}: ${e && e.message ? e.message : e}`);
  }
  return target;
}

// entry: the slug of the Feature Forge entry the question belongs to. A handler's question then starts with that entry's own developer.
function fileQuestion({ fromRole, chatId, title, body, stalledTask, entry, kind } = {}, opts = {}) {
  const pipelineDir = opts.pipelineDir || defaultPipelineDir();
  const now = new Date().toISOString();
  const from = need(fromRole, 'fromRole');
  const filedKind = kind === undefined || kind === null ? '' : text(kind);
  if (filedKind && !KNOWN_KINDS.includes(filedKind)) throw new Error(`question: unknown kind "${filedKind}"; known kinds: ${KNOWN_KINDS.join(', ')}`);
  const given = entry === undefined || entry === null ? '' : String(entry).trim();
  // No entry given: resolve it from the task the question is about (opts.taskId), or from opts.stalledTask.
  let resolution = null;
  if (!given) {
    const st = opts.stalledTask && typeof opts.stalledTask === 'object' ? opts.stalledTask : null;
    if (opts.taskId) resolution = entryForTask(pipelineDir, opts.taskId);
    else if (st && st.id && st.project) resolution = entryForTask(st.project, st.id);
  }
  const asked = resolution && resolution.entry ? resolution.entry : given;
  const slugOk = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(asked);
  const holder = holderFor(from, slugOk ? asked : '');
  if (!holder) throw new Error('question: the owner has nobody to ask');
  const slug = need(title, 'title').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'untitled';
  const record = {
    id: `${PREFIX}${slug}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    domain: SOURCE,
    source: SOURCE,
    title: text(title),
    promptContext: { rawText: need(body, 'body') },
    humanQueued: true,
    createdAt: now,
    status: 'waiting',
    question: { fromRole: from, chatId: text(chatId), holder, state: 'waiting', filedAt: now, since: now, passes: [], answer: null },
  };
  if (stalledTask && typeof stalledTask === 'object') {
    const { id, project, stage, reason, critical, folder, lastHistoryAt } = stalledTask;
    record.question.stalledTask = { id, project, stage, reason, critical };
    // topFeature is kept only when true, rank only when it is a whole number; any other value is left out.
    if (stalledTask.topFeature === true) record.question.stalledTask.topFeature = true;
    // A task parked on a design question that is not critical: the claim runs the small-question triage (src/design-question-settle.js).
    if (stalledTask.designQuestion === true) record.question.stalledTask.designQuestion = true;
    if (Number.isInteger(stalledTask.rank)) record.question.stalledTask.rank = stalledTask.rank;
    // The task's folder and the time of its last history entry when the question was asked; the claim checks them (stalledTaskMovedOn).
    Object.assign(record.question.stalledTask, snapshotOf({ folder, lastHistoryAt }));
  }
  appendHistoryEvent(record, 'filed', `question from ${from} to ${holder}`);
  // A role with no line in src/chain.json falls back to the ceo silently; the gap is recorded on this same write.
  if (!hasManagerLine(from)) appendHistoryEvent(record, 'chain-gap', `no manager line for ${from}; routed to ${holder}`);
  // The filed kind: a given owner-only kind stands; else the words' owner-only kind; else the given kind, or the kind the words give.
  // A stalled-task question's body is the pipeline's own record text (its stall reason), so only the title is the asker's words.
  const said = classifyQuestion(stalledTask ? text(title) : `${text(title)} ${text(body)}`);
  // On a stalled-task question the words are the title only, so a kind the filer passed stands over them.
  const wordsWin = ownerOnly(said) && !(stalledTask && filedKind);
  record.question.kind = ownerOnly(filedKind) ? filedKind : wordsWin ? said : filedKind || said;
  if (slugOk) record.question.entry = asked;
  // Filed anyway with no entry; the history says why the entry was not found.
  if (resolution && !resolution.entry) appendHistoryEvent(record, 'entry-not-resolved', `entry: not resolved (${resolution.reason})`.slice(0, 200));
  if (asked && !slugOk) appendHistoryEvent(record, 'entry-refused', `not an entry slug: ${asked.slice(0, 80)}; the general holder has it`);
  place(pipelineDir, record, null, opts);
  return record;
}

// Saves an answer to the saved-answers ledger (question-answers.js), once: the answer's ledgered mark says it is saved. A save that fails writes one
// log line and returns false; the answer stands either way. Returns true when it saved now.
function ledgerAnswer(record, pipelineDir) {
  const answer = record.question.answer;
  if (!answer || answer.ledgered) return false;
  try {
    saveAnswer({
      question: `${record.title}\n${(record.promptContext && record.promptContext.rawText) || ''}`,
      answer: answer.text,
      by: answer.by,
      basis: '',
      pipelineDir,
    });
  } catch (e) {
    console.error(`question: the answer to ${record.id} was not saved to the ledger: ${e && e.message ? e.message : e}`);
    return false;
  }
  answer.ledgered = true;
  return true;
}

// A change from a person or a chat. Refused while a lane holds the question (it is then in drafting/, which is not searched).
function change(id, decision, by, opts, hooks = {}) {
  if (typeof id !== 'string' || !/^question-[a-z0-9-]+$/.test(id)) throw new Error('question: bad id');
  const pipelineDir = opts.pipelineDir || defaultPipelineDir();
  for (const dir of PERSON_MOVABLE) {
    const file = recordPath(pipelineDir, dir, id);
    const { record, error } = readRecord(file);
    if (error) throw new Error(`question: cannot read ${file}: ${error}`);
    if (!record) continue;
    if (hooks.before) hooks.before(record);
    decide(record, decision, { by });
    if (hooks.after) hooks.after(record);
    delete record.blockedReason;
    delete record.blockedStage;
    delete record.terminalDisposition;
    const target = place(pipelineDir, record, file, opts);
    if (decision.action === 'answer' && ledgerAnswer(record, pipelineDir)) writeJsonAtomicSync(target, record);
    return record;
  }
  throw new Error('question: not open to change right now (a lane may have it, or there is no such question)');
}

function isRoleCall(args) {
  return Boolean(args) && 'holder' in args;
}

// The holder of a role call: a developer or developer:<slug>. The owner is never a holder here.
function holderName(holder) {
  const who = text(holder);
  if (!who) throw new Error('question: holder is required');
  if (roleOf(who) === OWNER) throw new Error('question: the owner is not a holder here');
  return who;
}

// The kind of a question: the newest non-empty kind over its passes, else the kind it was filed with ('' when there is none).
function kindOf(question) {
  const passes = Array.isArray(question.passes) ? question.passes : [];
  for (let i = passes.length - 1; i >= 0; i -= 1) {
    const k = passes[i] ? text(passes[i].kind) : '';
    if (k) return k;
  }
  return text(question.kind);
}

// The names two owner-only kinds go by in src/chain.json. The question-kinds names and the chain list are kept as they are; this maps between them.
const CHAIN_NAME = { deletion: 'permanent-delete', design: 'product-choice' };
function ownerOnly(kind) {
  const k = text(kind);
  return Boolean(k) && (isOwnerOnly(k) || isOwnerOnly(CHAIN_NAME[k] || k));
}

// The owner-only kind of a question (its filed kind or any pass kind), or '' when none is. One owner-only kind closes it to roles, whatever the passes say.
function ownerOnlyKindOf(question) {
  const passes = Array.isArray(question.passes) ? question.passes : [];
  const kinds = [question.kind, ...passes.map((p) => (p ? p.kind : ''))];
  return kinds.map(text).find(ownerOnly) || '';
}

// A holder answers the question it holds, recorded under the holder's own name and its chat id. Owner-only kinds are the owner's.
function roleAnswer(id, { holder, chatId, text: answerText } = {}, opts = {}) {
  const who = holderName(holder);
  const chat = text(chatId);
  return change(id, { action: 'answer', answer: answerText }, who, opts, {
    before(record) {
      const q = record.question;
      if (q.state !== 'waiting') return;
      if (q.holder !== who) throw new Error(`question: held by ${q.holder}`);
      const kind = kindOf(q);
      if (!kind) throw new Error('question: no kind given, pass it up or have it filed with one');
      const owner = ownerOnlyKindOf(q);
      if (owner) throw new Error(`question: owner-only kind (${owner}), only the owner answers it`);
    },
    after(record) {
      record.question.answer.chatId = chat;
    },
  });
}

// A holder passes the question it holds up the chain (a developer's goes to dev-manager). The chat id is kept on the pass.
function rolePassUp(id, { holder, chatId } = {}, opts = {}) {
  const who = holderName(holder);
  const chat = text(chatId);
  return change(id, { action: 'up', reason: `passed up by ${who}`, recommendation: '' }, who, opts, {
    before(record) {
      const q = record.question;
      if (q.state === 'waiting' && q.holder !== who) throw new Error(`question: held by ${q.holder}`);
    },
    after(record) {
      const passes = record.question.passes;
      passes[passes.length - 1].chatId = chat;
    },
  });
}

// Role call when given { holder, chatId, text } (answer); the owner's call { by, answer } is unchanged until the callers move.
function answerQuestion(id, args = {}, opts = {}) {
  if (isRoleCall(args)) return roleAnswer(id, args, opts);
  const { by, answer } = args;
  return change(id, { action: 'answer', answer }, by, opts);
}

// Role call when given { holder, chatId } (pass up); the owner's call { by, reason, recommendation } is unchanged until the callers move.
function passUp(id, args = {}, opts = {}) {
  if (isRoleCall(args)) return rolePassUp(id, args, opts);
  const { by, reason, recommendation } = args;
  return change(id, { action: 'up', reason, recommendation }, by, opts);
}

// Closes a question without an answer. The record moves to done/ with the reason; nothing is deleted and the chat is sent no answer.
function closeQuestion(id, { by, reason } = {}, opts = {}) {
  return change(id, { action: 'close', reason }, by, opts);
}

// Run by local-worker.sh after the question worker's tick moved the record to done/: put it where its new state says.
function settle(recordFile, opts = {}) {
  const { record } = readRecord(recordFile);
  if (!record) return null;
  const pipelineDir = path.resolve(path.dirname(recordFile), '..', '..');
  delete record.terminalDisposition;
  const target = place(pipelineDir, record, recordFile, opts);
  if (record.question.state === 'answered' && ledgerAnswer(record, pipelineDir)) writeJsonAtomicSync(target, record);
  const reportDir = opts.reportDir || process.env.AGENT_MANAGER_REPORT_DIR;
  if (reportDir && path.basename(path.dirname(target)) === 'done') {
    try {
      const records = [];
      for (const dir of ['pending', 'questions', 'done']) {
        for (const file of questionFiles(path.join(pipelineDir, 'queue', dir))) {
          const { record: found } = readRecord(file);
          if (found) records.push(found);
        }
      }
      manager.writeManagerReport(reportDir, manager.buildManagerReport(records));
    } catch (e) {
      console.error(`question: the manager report was not written: ${e && e.message ? e.message : e}`);
    }
  }
  return target;
}

// The question files in one queue folder. A folder that does not exist is empty; any other error is the caller's to see.
function questionFiles(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  return names.filter((n) => n.startsWith(PREFIX) && n.endsWith('.json')).map((n) => path.join(dir, n));
}

function view(record, where) {
  const q = record.question;
  const stalled = q.stalledTask ? { stalledTask: q.stalledTask } : {};
  return {
    ...stalled,
    ...(q.held ? { held: q.held } : {}),
    id: record.id,
    title: record.title,
    body: (record.promptContext && record.promptContext.rawText) || '',
    fromRole: q.fromRole,
    chatId: q.chatId,
    holder: q.holder,
    filedAt: q.filedAt,
    since: q.since,
    passes: q.passes,
    where,
    stuck: where === 'blocked' ? String(record.blockedReason || 'the worker could not decide') : '',
  };
}

// Delivery: an answer to a question a chat asked is sent back to that chat (question-notify.js). place() marks it pending, so it is on disk
// before anything is sent, and deliverPending() sends. Every command that changes a question ends with deliverPending(), so one that failed is
// tried again at the next such event. There is no timer. The chat plugin takes each question id once.
const delivered = (q) => Boolean(q.delivery) && q.delivery.state === 'delivered';

// Sends every answer its chat does not have yet. A closed chat is not tried again. When nothing answers, the rest are marked without being
// tried, so one dead chat plugin costs one time limit. Returns the ids delivered.
async function deliverPending(opts = {}) {
  const pipelineDir = opts.pipelineDir || defaultPipelineDir();
  const send = opts.deliver || notify.deliver;
  const sent = [];
  let down = null;
  for (const file of questionFiles(path.join(pipelineDir, 'queue', 'done'))) {
    const { record } = readRecord(file);
    if (!record) continue;
    const q = record.question;
    if (q.state !== 'answered' || !q.chatId || delivered(q) || (q.delivery && q.delivery.state === 'closed')) continue;
    let result;
    try {
      result = down || await send(record, { pipelineDir });
    } catch (e) {
      result = { ok: false, reason: `delivery failed: ${(e && e.message) || e}` };
    }
    if (result.unreachable) down = result;
    const state = result.ok ? 'delivered' : result.closed ? 'closed' : 'failed';
    const attempts = ((q.delivery && q.delivery.attempts) || 0) + 1;
    q.delivery = { state, at: new Date().toISOString(), attempts, reason: result.ok ? '' : String(result.reason || 'not delivered') };
    appendHistoryEvent(record, `question-answer-${state}`, (q.delivery.reason || `sent to ${q.chatId}`).slice(0, 200));
    writeJsonAtomicSync(file, record);
    if (result.ok) sent.push(record.id);
  }
  return sent;
}

// Every question still waiting, and every answered one whose chat could not be given the answer (it carries `undelivered`), oldest first. One that cannot be read is listed as { id, where, unreadable: true, reason }, first.
function listOpen(opts = {}) {
  const queue = path.join(opts.pipelineDir || defaultPipelineDir(), 'queue');
  const seen = new Set();
  const out = [];
  const add = (file, where) => {
    const id = path.basename(file, '.json');
    const { record, error } = readRecord(file);
    if (seen.has(id) || (!record && !error)) return;
    seen.add(id);
    if (error) out.push({ id, where, unreadable: true, reason: error });
    else if (record.question.state === 'waiting') out.push(view(record, where));
    else if (record.question.state === 'answered') {
      const d = record.question.delivery;
      if (d && (d.state === 'failed' || d.state === 'closed')) out.push({ ...view(record, where), undelivered: d.reason });
    }
  };
  const drafting = path.join(queue, 'drafting');
  let lanes = [];
  try {
    lanes = fs.readdirSync(drafting);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  for (const lane of lanes) questionFiles(path.join(drafting, lane)).forEach((f) => add(f, 'working'));
  for (const dir of OPEN_DIRS) questionFiles(path.join(queue, dir)).forEach((f) => add(f, dir));
  return out.sort((a, b) => String(a.filedAt || '').localeCompare(String(b.filedAt || '')));
}

// FF-46: the task record for a stalled task, found in one of the queue folders of its project, or null.
function findTaskFile(pipelineDir, id) {
  if (!pipelineDir || !id || /[\/\\]/.test(String(id))) return null;
  const queue = path.join(pipelineDir, 'queue');
  for (const d of TASK_DIRS) {
    const file = path.join(queue, d, `${id}.json`);
    if (fs.existsSync(file)) return { file, where: d };
  }
  for (const lane of laneFolders(queue)) {
    const file = path.join(queue, 'drafting', lane, `${id}.json`);
    if (fs.existsSync(file)) return { file, where: 'drafting' };
  }
  return null;
}

// The Feature Forge entry of a task: its own featureSlug, else its piece's hub's slug (resolveFeatureSlug). Never throws: { entry, reason }.
// feature-rank is required here, not at the top, so loading this module never pulls it in.
function entryForTask(pipelineDir, taskId) {
  try {
    const dir = pipelineDir || defaultPipelineDir();
    const found = findTaskFile(dir, taskId);
    if (!found) return { entry: null, reason: 'task not found' };
    const rec = JSON.parse(fs.readFileSync(found.file, 'utf8'));
    const { resolveFeatureSlug } = require('./feature-rank.js');
    const slug = resolveFeatureSlug(dir, rec);
    if (!slug) return { entry: null, reason: 'no feature' };
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return { entry: null, reason: 'not an entry slug' };
    return { entry: slug, reason: '' };
  } catch (e) {
    return { entry: null, reason: e && e.message ? e.message : String(e) };
  }
}

// FF-46: the outcome of a stalled case, worked out when it is read from the task's own record. Nothing is stored.
function outcomeFor(stalled, answered) {
  if (!stalled || !stalled.id) return 'task record not found';
  const found = findTaskFile(stalled.project, stalled.id);
  if (!found) return 'task record not found';
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(found.file, 'utf8'));
  } catch (e) {
    return 'task record unreadable';
  }
  if (rec.mergedAt) return 'merged';
  if (found.where === 'drafting') return 'moved';
  if (found.where === 'blocked' || found.where === 'needs-clarification') return answered ? 'stalled again' : 'no outcome yet';
  if (found.where !== stalled.stage) return 'moved';
  return 'no outcome yet';
}

// FF-46: the answer text is JSON from actOnStalled; anything else is shown as it is, marked unparsed.
function parsedAnswer(answer) {
  if (!answer || typeof answer.text !== 'string') return null;
  try {
    const v = JSON.parse(answer.text);
    return v && typeof v === 'object' ? { ...v, unparsed: false } : { raw: answer.text, unparsed: true };
  } catch (e) {
    return { raw: answer.text, unparsed: true };
  }
}

// FF-46: every question that carries a stalledTask, waiting or answered, in any queue folder. listOpen is unchanged.
function listCases(opts = {}) {
  const queue = path.join(opts.pipelineDir || defaultPipelineDir(), 'queue');
  const files = [];
  const drafting = path.join(queue, 'drafting');
  let lanes = [];
  try {
    lanes = fs.readdirSync(drafting);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  for (const lane of lanes) questionFiles(path.join(drafting, lane)).forEach((f) => files.push([f, 'working']));
  for (const dir of OPEN_DIRS) questionFiles(path.join(queue, dir)).forEach((f) => files.push([f, dir]));
  const out = [];
  for (const [file, where] of files) {
    const { record } = readRecord(file);
    if (!record || !record.question.stalledTask) continue;
    const q = record.question;
    const st = q.stalledTask;
    out.push({
      id: record.id,
      title: record.title,
      where,
      state: q.state,
      fromRole: q.fromRole,
      holder: q.holder,
      stalledTask: st,
      stage: st.stage,
      reason: st.reason,
      action: parsedAnswer(q.answer),
      passes: q.passes,
      usageLog: q.usageLog || [],
      outcome: outcomeFor(st, Boolean(q.answer)),
    });
  }
  return out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

// Offers the questions no lane can see: every one in questions/ or done/ that belongs somewhere else moves there (an answered one belongs in done/). questions/ holds
// those filed before the worker existed; done/ those a lane finished without settling them. Returns the ids moved.
function release(opts = {}) {
  const pipelineDir = opts.pipelineDir || defaultPipelineDir();
  const moved = [];
  for (const from of ['questions', 'done']) {
    for (const file of questionFiles(path.join(pipelineDir, 'queue', from))) {
      const { record } = readRecord(file);
      if (!record) continue;
      delete record.question.held; // a lane starts: a held question is tried again
      if (dirFor(record.question, opts) === from) continue;
      delete record.terminalDisposition;
      place(pipelineDir, record, file, opts);
      moved.push(record.id);
    }
  }
  return moved;
}

// Offers the questions held on this kind of cause to the lanes again (question-fault.js calls it when a read worked). Returns their ids.
function releaseHeld(kind, opts = {}) {
  const pipelineDir = opts.pipelineDir || defaultPipelineDir();
  const moved = [];
  for (const file of questionFiles(path.join(pipelineDir, 'queue', 'questions'))) {
    const { record } = readRecord(file);
    if (!record || !record.question.held || record.question.held.kind !== kind) continue;
    delete record.question.held;
    appendHistoryEvent(record, 'question-released', `a read worked again (${kind})`);
    place(pipelineDir, record, file, opts);
    moved.push(record.id);
  }
  return moved;
}

// Restarts a stalled-task question: it goes back to the dev manager with the new stage, reason and body. Refused (returns { ok: false, reason } and
// changes nothing) while a lane holds it in drafting/, or when it is not waiting. The old body is kept as one `Earlier stall:` line after the new body.
// Never throws.
function restall(questionId, { stage, reason, ...snapshot } = {}, bodyText, opts = {}) {
  try {
    if (typeof questionId !== 'string' || !/^question-[a-z0-9-]+$/.test(questionId)) return { ok: false, reason: 'bad id' };
    const pipelineDir = opts.pipelineDir || defaultPipelineDir();
    const queue = path.join(pipelineDir, 'queue');
    for (const lane of laneFolders(queue)) {
      if (fs.existsSync(path.join(queue, 'drafting', lane, `${questionId}.json`))) return { ok: false, reason: 'a lane holds it (drafting/)' };
    }
    for (const dir of PERSON_MOVABLE) {
      const file = recordPath(pipelineDir, dir, questionId);
      const { record, error } = readRecord(file);
      if (error) return { ok: false, reason: `cannot read ${file}: ${error}` };
      if (!record) continue;
      const q = record.question;
      if (q.state !== 'waiting') return { ok: false, reason: `not waiting (${q.state})` };
      if (!q.stalledTask) return { ok: false, reason: 'not a stalled-task question' };
      const newStage = need(stage, 'stage');
      const newReason = need(reason, 'reason');
      const newBody = need(bodyText, 'body');
      const holder = holderFor(q.fromRole, q.entry);
      if (!holder) return { ok: false, reason: 'nobody above to ask' };
      const now = new Date().toISOString();
      const oldBody = text(record.promptContext && record.promptContext.rawText).replace(/\s+/g, ' ');
      const keep = oldBody ? `\nEarlier stall: ${oldBody}` : '';
      record.promptContext = { ...(record.promptContext || {}), rawText: `${newBody}${keep}` };
      q.stalledTask = { ...q.stalledTask, stage: newStage, reason: newReason, ...snapshotOf(snapshot) };
      q.holder = holder;
      q.since = now;
      delete q.held;
      delete record.blockedReason;
      delete record.blockedStage;
      record.status = 'waiting';
      appendHistoryEvent(record, 'restalled', `${newStage}: ${newReason}`.slice(0, 200));
      place(pipelineDir, record, file, opts);
      return { ok: true };
    }
    return { ok: false, reason: 'no such open question' };
  } catch (e) {
    return { ok: false, reason: (e && e.message) || String(e) };
  }
}

module.exports = { SOURCE, defaultPipelineDir, fileQuestion, listOpen, listCases, answerQuestion, passUp, closeQuestion, decide, place, settle, release, releaseHeld, deliverPending, isQuestion, dirFor, restall, MOVED_ON_STAGES, closeMovedOn, stalledTaskMovedOn, closeEnded };

if (require.main === module) {
  const [command, argument] = process.argv.slice(2);
  try {
    let result;
    if (command === 'file') result = fileQuestion(JSON.parse(argument));
    else if (command === 'list') result = listOpen();
  else if (command === 'cases') result = listCases();
    else if (command === 'answer') {
      const a = JSON.parse(argument);
      result = answerQuestion(a.id, a);
    } else if (command === 'up') {
      const a = JSON.parse(argument);
      result = passUp(a.id, a);
    } else if (command === 'close') {
      const a = JSON.parse(argument);
      result = closeQuestion(a.id, a);
    } else if (command === 'release') result = { released: release() };
    else if (command === 'settle') result = { placed: settle(argument) };
    else throw new Error('usage: question.js file <json> | list | answer <json> | up <json> | close <json> | release | settle <record file>');
    process.stdout.write(JSON.stringify(result));
    // The decision is saved and printed. A delivery problem is recorded on the question, never reported as this command failing.
    if (command !== 'list') {
      deliverPending().catch((e) => console.error(`question: could not deliver the answers: ${e && e.message ? e.message : e}`));
    }
  } catch (e) {
    console.error(e && e.message ? e.message : String(e));
    process.exit(1);
  }
}
