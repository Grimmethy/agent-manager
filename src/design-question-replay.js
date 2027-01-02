'use strict';

// Shows what the design-question triage would do with real parked tasks, and changes nothing: no task file, no ledger file, no question record.
//   node src/design-question-replay.js <parked task file>...     prints one JSON line per task: { id, action, reason, file?, line?, fact? }
// The questions go to the lane's own provider (src/model-provider.js), like every other question. triageTaskOf and askThrough are what a caller needs to
// run the triage on a queue record.

const fs = require('node:fs');
const path = require('node:path');
const { runDesignQuestionTriage, Q1_TEXT } = require('./design-question-triage.js');
const { estimateTokens, PROMPT_LIMIT_TOKENS } = require('./stall-steps.js');
const { codeLinesFor } = require('./stall-code-lines.js');
const { isOwnerOnly } = require('./chain.js');

const text = (v) => (typeof v === 'string' ? v.trim() : '');

// A queue record has no body and no project field: its question is in needsClarification, its request in promptContext, its repo in generatedForRepoRoot.
// A record that a node worked on came back with the NODE's repo path in that field, so its repo is ownRepo: the one whose queue holds the record.
function triageTaskOf(record, ownRepo = '') {
  const parked = record.needsClarification || {};
  const questions = Array.isArray(parked.openQuestions) ? parked.openQuestions.map(text).join('\n') : text(parked.openQuestions);
  const kind = text(parked.kind);
  return {
    id: record.id,
    body: [text(record.title), questions, text((record.promptContext || {}).rawText)].filter(Boolean).join('\n\n'),
    question: questions,
    project: record.fromNode || record.nodeRepoPath ? text(ownRepo) : text(record.generatedForRepoRoot),
    reply: kind ? { kind } : null,
  };
}

const NOTHING_TO_DO = 'Is there anything to do in this task? "none" only when the text itself says so (no findings, not applicable, already done). An open question, a missing file or a stopped draft is not "none".\n'
  + 'Reply ONE JSON object: {"answer": "none" or "yes", "quote": "the words of the text that show it, copied exactly"}';
const A_FACT = 'Is the open question a fact that the code below answers? "yes" only when one line of that code settles it. A choice between ways to build something is "no".\n'
  + 'Reply ONE JSON object: {"answer": "yes" or "no", "file": "path as in the heading", "line": number, "fact": "the text of that line, copied exactly, without its number"}';

const NAMED_FILE = /(?<![\w./-])(?:[\w@-][\w@.-]*\/)+[\w@.-]+\.[a-z]+\b/g; // a file the question names without a line: its first lines are shown

function parse(response) {
  const s = String(response || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('the reply is not one JSON object');
  return JSON.parse(s.slice(start, end + 1));
}

// ask() for the triage: one small question per call. A prompt over the model's limit throws, so the triage sends the task up.
function askThrough(call, codeFor = codeLinesFor) {
  return async ({ question, body, task, repoRoot }) => {
    let prompt = `A task was parked. Its text:\n${body}\n\n${NOTHING_TO_DO}`;
    if (question !== Q1_TEXT) {
      const asked = task.question || body;
      const code = codeFor({ stopText: asked, namedFiles: [...new Set(asked.match(NAMED_FILE) || [])] }, repoRoot);
      if (!code.text) return { answer: 'no' }; // the question names no code that is there: nothing a line could settle
      prompt = `A task was parked with this open question:\n${asked}\n\nThe code it names:\n${code.text}\n\n${A_FACT}`;
    }
    const tokens = estimateTokens(prompt);
    if (tokens > PROMPT_LIMIT_TOKENS) throw new Error(`prompt over limit (${tokens} > ${PROMPT_LIMIT_TOKENS} tokens)`);
    const result = await call(prompt);
    return parse(result && result.response);
  };
}

// tasks: parked queue records. deps: { ask, registeredFor(project), isOwnerOnly?, stalledCritical?(record), ownRepo?(record) }. Returns [{ id, action, reason, ... }].
async function replayDesignQuestionTriage(tasks, deps) {
  const out = [];
  for (const record of tasks) {
    const result = await runDesignQuestionTriage({
      task: triageTaskOf(record, deps.ownRepo && deps.ownRepo(record)),
      ask: deps.ask,
      registeredFor: deps.registeredFor,
      isOwnerOnly: deps.isOwnerOnly || isOwnerOnly,
      stalledCritical: deps.stalledCritical ? deps.stalledCritical(record) : null,
      ledger: { append: () => {} },
    });
    out.push({ id: record.id, ...result });
  }
  return out;
}

async function main(files) {
  const projects = require('./pool-projects.js').registeredProjects({ active: {} });
  const home = process.env.AGENT_MANAGER_PIPELINE_DIR || path.join(__dirname, '..');
  const critical = new Set(require('./critical-state.js').readCriticalList(home).map((c) => c.id));
  const source = require('./question.js').SOURCE; // answered by the model a lane answers questions with
  const provider = require('./model-provider.js').providerFor({ source });
  for (const file of files) {
    const queueOwner = projects.find((p) => path.resolve(file).startsWith(path.join(p.pipelineDir, 'queue') + path.sep));
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    const [row] = await replayDesignQuestionTriage([record], {
      ask: askThrough((prompt) => provider.call({ prompt, think: true, temperature: 0.2, source }, 1)),
      registeredFor: (project) => projects.find((p) => p.repoRoot === project) || null,
      stalledCritical: (r) => (critical.has(r.id) ? r : null),
      ownRepo: () => (queueOwner ? queueOwner.repoRoot : ''),
    });
    process.stdout.write(`${JSON.stringify(row)}\n`);
  }
}

if (require.main === module) {
  const files = process.argv.slice(2);
  if (!files.length) {
    process.stderr.write('usage: design-question-replay.js <parked task file>...\n');
    process.exitCode = 2;
  } else {
    main(files).catch((e) => { process.stderr.write(`design-question-replay: ${e.message}\n`); process.exitCode = 1; });
  }
}

module.exports = { replayDesignQuestionTriage, triageTaskOf, askThrough };
