'use strict';

// A stalled-task question whose reader never ran (the project is not registered, the claude call threw) is held, not passed up: it is no decision, and
// the next holder's call would fail the same way. The question keeps its holder and its state and carries question.held { kind, cause, at, detail? }; question.js
// places it in queue/questions/, where no lane claims it. The cause is reported as ONE concern while an earlier one with that title is still open.
// A held question is offered again by an event, never a timer: a stalled read that worked releases the 'call' holds, and a lane's start releases all of them.

const { appendHistoryEvent } = require('./task-history.js');

// The model did run on these and could not finish, so waiting clears nothing: the question goes up as before, but never to the owner.
const RAN_KINDS = ['max_tokens', 'turn_limit'];
const CAUSE_CHARS = 160;

// One cause, one text: numbers (exit codes, durations, ids) and everything after 'stdout:' differ from call to call. A known error kind is its own cause.
function causeOf(error) {
  if (error && error.kind === 'credentials') return 'claude call failed: Claude authentication failed';
  const message = String((error && error.message) || error).split(/\bstdout:/)[0];
  return `claude call failed: ${message}`.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, CAUSE_CHARS);
}

const ranAndFailed = (error) => Boolean(error) && RAN_KINDS.includes(error.kind);

// Files the concern unless one with this title is open (anywhere but done/). Returns the open or new concern's id.
function reportFault({ cause, questionId, taskId }, { pipelineDir, concerns = require('./concern.js'), concernOpts = {} } = {}) {
  const dir = pipelineDir || require('./question.js').defaultPipelineDir();
  const title = `Questions are held: ${cause}`;
  const open = concerns.list(dir).find((c) => c.title === title && c.where !== 'done');
  if (open) return open.id;
  const body = [
    `A manager's question could not be read, so it is held and nobody was asked. Cause: ${cause}`,
    `First held question: ${questionId}, about the stalled task ${taskId}. Every question held on this cause has question.held.cause in queue/questions/.`,
    'Wanted: the cause fixed. The held questions are offered again when a later read works and when a lane starts.',
  ].join('\n');
  return concerns.file(dir, { title, body, premium: true, by: 'question-handler' }, concernOpts).id;
}

// Holds the question in memory (local-worker.sh then settles the record) and reports the cause. A report that cannot be written is logged and noted on the
// question; the question is held all the same. Never throws.
function holdOnFault(task, { kind, cause, detail }, opts = {}) {
  task.question.held = { kind, cause, at: new Date().toISOString() };
  if (detail) task.question.held.detail = String(detail).slice(0, 300);
  appendHistoryEvent(task, 'question-held', cause.slice(0, 200));
  try {
    const stalled = task.question.stalledTask || {};
    task.question.held.concern = module.exports.reportFault({ cause, questionId: task.id, taskId: stalled.id }, opts);
  } catch (e) {
    const why = String((e && e.message) || e).slice(0, 200);
    appendHistoryEvent(task, 'question-held-not-reported', why);
    console.error(`question-fault: ${task.id} is held but its cause was not reported: ${why}`);
  }
}

// A read worked, so calls work again: the questions held on a failed call go back to the lanes. A problem here never undoes the read. Returns the ids.
function callsWorkAgain(opts = {}) {
  try {
    return require('./question.js').releaseHeld('call', opts);
  } catch (e) {
    console.error(`question-fault: the held questions were not offered again: ${(e && e.message) || e}`);
    return [];
  }
}

module.exports = { causeOf, ranAndFailed, reportFault, holdOnFault, callsWorkAgain };
