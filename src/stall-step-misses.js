'use strict';

// A small step (src/stall-steps.js) the lane's model could not do is kept as a case, and the second case of the same kind becomes a fix task (Feature Forge 'The dev
// manager runs on small models', FF-11; owner 2026-12-13: a small model tries, a failure is escalated and then investigated so that it can succeed next time).
// question-handler.js calls recordMiss once, after the bigger model settled the case. No timer, no poll.
//
// The file: <pipeline dir>/queue-events/stall-step-misses.jsonl, one line per case: { at, taskId, step, model, reply, reason, chosen }.
// A call that threw is kept but files nothing: the model never saw the step, so making the step easier would not help.
// Failure states: the line cannot be written or the task cannot be filed -> one log line, and the question goes on. recordMiss never throws.

const fs = require('fs');
const path = require('path');

const FILE = path.join('queue-events', 'stall-step-misses.jsonl');
const SHOWN_CHARS = 1500; // of a raw reply in the task text; the whole reply stays in the file
const messageOf = (e) => (e && e.message) || String(e);

// Two reasons are the same kind when they are equal without their numbers and quoted text. The words of a JSON error depend on the reply, so those are one kind.
function kindOf(reason) {
  const s = String(reason || '');
  if (/^the model asked for the bigger read/.test(s)) return 'the model asked for the bigger read';
  if (/JSON/.test(s)) return 'the reply was not one JSON object';
  return s.replace(/"[^"]*"|'[^']*'/g, '').replace(/\d+/g, '').replace(/\s+/g, ' ').trim();
}

function readCases(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return text.split('\n').flatMap((line) => {
    try { const c = JSON.parse(line); return c && typeof c === 'object' ? [c] : []; } catch { return []; }
  });
}

function caseText(c) {
  const reply = typeof c.reply === 'string' ? c.reply.slice(0, SHOWN_CHARS) : '(no reply: the prompt was not sent)';
  return `- ${c.at}, task ${c.taskId}, model ${c.model}\n  why it failed: ${c.reason}\n  the reply: ${reply}\n  the bigger model chose: ${JSON.stringify(c.chosen)}`;
}

function fixFor(cases, step, kind, file) {
  return {
    repo: 'agent-manager',
    title: `The small model misses the "${step}" step of a stall again and again: ${kind}`.slice(0, 200),
    seen: `${cases.length} stalls went to the bigger model because the "${step}" step failed the same way.\n${cases.map(caseText).join('\n')}\nEvery case, with the whole reply: ${file}`,
    cost: 'each one is a call to a bigger model for a stall the lane could have settled',
    wanted: `the "${step}" step made easier: more facts worked out by script, a shorter list or a smaller question. No bigger model and no retry.`,
    check: 'a test runs the step on the cases above, with the replies as given, and shows what the step now asks and gets',
    where: `src/stall-steps.js, step ${step}: ${kind}`,
    keys: [`small step ${step} missed`, kind],
  };
}

// The filing path of the dev manager's own 'file-fix' action: its search adds a sighting when the task exists already, so asking again never files a second one.
function defaultFileFix(fix, taskId, by) {
  return require('./manager-action-routes.js').actionRoutes({ fix })['file-fix']({ id: taskId }, { by, blocking: false });
}

// miss: { taskId, step, model, reply, reason, chosen, by }. deps: { pipelineDir, fileFix, now }. -> { count, filed } or null when it could not be kept.
async function recordMiss({ by = 'dev-manager', ...miss } = {}, deps = {}) {
  try {
    if (process.env.NODE_TEST_CONTEXT && !deps.pipelineDir) throw new Error('no write to the real pipeline in a test run: pass pipelineDir');
    const file = path.join(deps.pipelineDir || require('./question.js').defaultPipelineDir(), FILE);
    const { taskId, step, model, reply, reason, chosen } = miss;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ at: deps.now || new Date().toISOString(), taskId, step, model, reply, reason, chosen })}\n`);
    const kind = kindOf(reason);
    const same = readCases(file).filter((c) => c.step === step && kindOf(c.reason) === kind);
    if (same.length < 2 || /^call threw/.test(String(reason))) return { count: same.length, filed: null };
    const filed = await (deps.fileFix || defaultFileFix)(fixFor(same, step, kind, file), taskId, by);
    if (!filed || filed.ok !== true) throw new Error(`the fix for the "${step}" step was not filed: ${(filed && filed.reason) || 'no answer'}`);
    return { count: same.length, filed: filed.taskId || filed.sighted };
  } catch (e) {
    console.error(`stall step miss of ${miss.taskId}: ${messageOf(e)}`);
    return null;
  }
}

module.exports = { recordMiss, kindOf, FILE };
