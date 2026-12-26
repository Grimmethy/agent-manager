#!/usr/bin/env node
'use strict';

// FF-48: a developer, dev manager or CEO chat takes one action on a case. Usage, from any chat that may run commands:
//   node scripts/manager-act.js <<'EOF'
//   {"taskId": "adhoc-...", "action": "correction", "by": "dev-manager", "reason": "why", "text": "what the task needs to know"}
//   EOF
// Actions and their checks: src/manager-action.js (the same ones the dev manager's own answers go through); rewrite also takes acceptanceCriteria
// and dropped, file-fix takes fix. The chat says which role it works as; the owner is not a role here, and merge, discard, archive and the critical
// list are refused by name. The action and its reason go on the task's history. Nothing here writes a queue file.
// Prints one JSON line with a `say` sentence for the chat. Exit 0 done, 1 not done, 2 the input cannot be used.
// Failure states: a refusal stays on the task's history and is filed as a question to the next role up, in this same call.

const { takeAction } = require('../src/manager-action.js');
const ROLES = ['developer', 'dev-manager', 'ceo'];
const messageOf = (e) => (e && e.message) || String(e);

// The task's record as it is now, with the registered project it lives in; null when no project has it.
function findCase(taskId, projects, find) {
  for (const project of projects) {
    const loc = project && project.pipelineDir ? find(taskId, { pipelineDir: project.pipelineDir }) : null;
    if (loc && loc.data) return { project, loc };
  }
  return null;
}

async function act(input, deps = {}) {
  const { taskId, action, by, reason, text, acceptanceCriteria, dropped, fix } = input && typeof input === 'object' ? input : {};
  const bad = (say) => ({ ok: false, code: 2, say });
  const missing = Object.entries({ taskId, action, by, reason }).find(([, v]) => typeof v !== 'string' || !v.trim());
  if (missing) return bad(`${missing[0]} is required.`);
  if (!ROLES.includes(by)) return bad(`"${by}" cannot act on a case: by is one of ${ROLES.join(', ')}.`);
  const projects = deps.projects || require('../src/pool-projects.js').registeredProjects({ active: {} });
  let found;
  try {
    found = findCase(taskId, projects, deps.find || require('../src/queue-owner.js').find);
  } catch (e) {
    return bad(`The record of ${taskId} could not be read: ${messageOf(e)}`);
  }
  if (!found) return bad(`No registered project has a task ${taskId}.`);
  const { project, loc } = found;
  const { premiumPriority, promptContext, question } = loc.data;
  const routes = (deps.actionRoutes || require('../src/manager-action-routes.js').actionRoutes)({ text, project: project.repoRoot, pipelineDir: project.pipelineDir, fix });
  let result;
  try {
    result = await (deps.takeAction || takeAction)({ task: { id: taskId, premiumPriority: premiumPriority === true, promptContext, question }, action, reason, by, text, acceptanceCriteria, dropped }, routes);
  } catch (e) {
    result = { ok: false, refusedBy: 'error', reason: messageOf(e) };
  }
  if (result && result.ok === true) return { ok: true, code: 0, say: `Done: ${action} on ${taskId}, recorded as ${by}.` };
  const why = (result && result.reason) || 'refused';
  if (result && result.movedOn === true) return { ok: false, code: 1, say: `Nothing was sent: ${why}.` };
  // The caller can mend its own input, so only a real refusal goes up.
  if (result && result.refusedBy === 'input') return bad(`${why}.`);
  try {
    const fileQuestion = deps.fileQuestion || require('../src/question.js').fileQuestion;
    const q = fileQuestion({
      fromRole: by,
      title: `${action} refused on ${taskId}`,
      body: `The ${by} chat wanted "${action}" on ${taskId}.\nIts reason: ${reason}\nRefused: ${why}${text ? `\nThe text it wanted to send: ${text}` : ''}`,
      stalledTask: { id: taskId, project: project.pipelineDir, stage: loc.state, reason: why },
    });
    return { ok: false, code: 1, say: `Refused: ${why}. It went up to ${q.question.holder}.`, questionId: q.id };
  } catch (e) {
    return { ok: false, code: 1, say: `Refused: ${why}. It could not be sent up: ${messageOf(e)}` };
  }
}

async function main() {
  let input;
  try {
    input = JSON.parse(require('fs').readFileSync(0, 'utf8'));
  } catch (e) {
    input = null;
    console.error(`the input is not JSON: ${messageOf(e)}`);
  }
  const out = await act(input);
  console.log(JSON.stringify(out));
  process.exitCode = out.code;
}

if (require.main === module) main();
module.exports = { act, ROLES };
