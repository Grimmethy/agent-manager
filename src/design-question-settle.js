'use strict';

// A task parked on a design question that is no critical task: the claimed question runs the small-question triage and is closed with what it found.
// AGENT_MANAGER_DESIGN_QUESTION_TRIAGE: unset = off, nothing is asked; "record" = asked, the wanted action is written down and the parked task is not
// touched; "on" = a fact found in the code is also delivered to the parked task as the dev manager's answer. An archive stays a suggestion in both.
// What is left is a decision: the question is closed and the task stays parked for its present readers, so the owner's list does not grow.

const fs = require('node:fs');
const path = require('node:path');
const { runDesignQuestionTriage } = require('./design-question-triage.js');
const { triageTaskOf, askThrough } = require('./design-question-replay.js');
const { isOwnerOnly } = require('./chain.js');
const questions = require('./question.js');

const LOG_FILE = 'design-question-triage.log.jsonl';

function triageMode(env = process.env) {
  const value = String(env.AGENT_MANAGER_DESIGN_QUESTION_TRIAGE || '').trim().toLowerCase();
  return value === 'record' || value === 'on' ? value : 'off';
}

// The mark the draft writes when it stops on a design question.
function isDesignPark(record) {
  return /BLOCKER-TYPE:\s*design-question\b/i.test(JSON.stringify((record && record.needsClarification) || {}));
}

// act(reply, wanted, by): the handler's gated action on the stalled task. Returns the handler's outcome object.
async function settleDesignQuestion(task, { ctx = {}, project, act }) {
  const parked = task.question.stalledTask;
  const home = ctx.pipelineDir || questions.defaultPipelineDir();
  const mode = triageMode(ctx.env || process.env);
  const label = ctx.label || require('./model-provider.js').labelFor(task);
  const by = `${task.question.holder} (steps: ${label})`;
  const close = (result) => {
    questions.decide(task, { action: 'answer', answer: JSON.stringify({ ...result, mode }) }, { by });
    return { outcome: result.action, summary: `${result.action}: ${result.reason}: ${task.title}`.slice(0, 300), detail: { state: task.question.state, holder: task.question.holder } };
  };
  if (mode === 'off') return close({ action: 'left-parked', reason: 'the design-question triage is switched off' });
  if (!project) return close({ action: 'left-parked', reason: `project not registered: ${parked.project}` });
  const loc = await (ctx.find || require('./queue-owner.js').find)(parked.id, { pipelineDir: project.pipelineDir });
  if (!loc || !loc.data) return close({ action: 'left-parked', reason: 'the parked task record was not found' });
  const provider = ctx.provider || require('./model-provider.js').providerFor(task);
  const projects = ctx.projects || require('./pool-projects.js').registeredProjects({ active: {} });
  const result = await runDesignQuestionTriage({
    task: triageTaskOf(loc.data, project.repoRoot),
    ask: askThrough((prompt) => provider.call({ prompt, think: true, temperature: 0.2, source: questions.SOURCE }, 1)),
    registeredFor: (repoRoot) => projects.find((p) => p.repoRoot === repoRoot) || null,
    isOwnerOnly,
    stalledCritical: null, // a critical stall never gets this mark (src/stalled-task-question.js)
    ledger: { append: (row) => fs.appendFileSync(path.join(home, LOG_FILE), `${JSON.stringify({ taskId: parked.id, mode, ...JSON.parse(row) })}\n`) },
  });
  if (result.action !== 'answered' || mode !== 'on') return close(result.action === 'up' ? { ...result, action: 'left-parked' } : result);
  const found = `${result.file}:${result.line}: ${result.fact}`;
  const answer = `The code already settles this question. ${found}\nBuild against that line; do not ask again.`;
  const reply = { kind: 'other', action: 'answer', answer, basis: found, evidence: found };
  const done = await act(reply, { action: 'answer', text: answer, reason: result.reason }, by);
  // A refused delivery is no question for the next holder: the refusal stands in the passes, and the task stays parked.
  return done.outcome === 'passed-up' ? close({ ...result, action: 'left-parked', reason: 'the answer was found but not delivered' }) : done;
}

module.exports = { triageMode, isDesignPark, settleDesignQuestion, LOG_FILE };
