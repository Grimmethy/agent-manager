'use strict';

// Queue-time chain planner (step 2 of the "cut when queued" chain).
// When a task is queued, the local planner model is asked to split it into an ordered list
// of steps. On success the record gets `chain` (each step with an id and status 'queued')
// and cutPending is cleared to false. On any failure (the planner throws, there is no free
// model, or the output is not a valid step list) the record gets cutPending true, no chain,
// and one entry is logged to pipeline history. One call per queued record: no timer and no
// repeat loop.
//
// Facts confirmed in src/local-client.js: callOnce({ prompt, ... }) resolves to the raw
// Ollama result whose `response` field holds the model text. A held Forge lease, which is
// how "no free model" surfaces, throws gpuGuard.ForgePauseError before any network call.

const client = require('./local-client.js');
const history = require('./pipeline-history.js');
const gpuGuard = require('./gpu-guard.js');

function buildPrompt(record) {
  const title = String(record.title || '').trim();
  const description = String(record.description || '').trim();
  return [
    'Split the following task into an ordered list of steps.',
    'Reply with ONLY a JSON object of the form {"steps":[{"title":"..."}]} and nothing else.',
    '',
    `Title: ${title}`,
    description ? `Description: ${description}` : '',
  ].filter(Boolean).join('\n');
}

// Returns the list of trimmed step titles, or null when the text is not a valid, non-empty
// step list where every step has a non-empty string title.
function parseStepTitles(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text || '').trim());
  } catch {
    return null;
  }
  const steps = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.steps) ? parsed.steps : null);
  if (!steps || steps.length === 0) return null;
  const titles = [];
  for (const step of steps) {
    const title = step && typeof step.title === 'string' ? step.title.trim() : '';
    if (!title) return null;
    titles.push(title);
  }
  return titles;
}

function failureReason(err) {
  if (err instanceof gpuGuard.ForgePauseError) return 'no-free-model';
  return 'planner-error';
}

// Plans the chain for one queued record and mutates it in place.
// Resolves to { ok: true, chain } on success, or { ok: false, reason } on failure.
async function planChainAtQueue(record, { pipelineDir = null } = {}) {
  let reason = null;
  let titles = null;
  try {
    // No model, numCtx, keep_alive or timeoutMs here: callOnce takes them from local-client.js.
    const result = await client.callOnce({ prompt: buildPrompt(record) });
    titles = parseStepTitles(result && result.response);
    if (!titles) reason = 'invalid-output';
  } catch (err) {
    reason = failureReason(err);
  }

  if (titles) {
    record.chain = titles.map((title, i) => ({ id: `${record.id}-s${i + 1}`, title, status: 'queued' }));
    record.cutPending = false;
    return { ok: true, chain: record.chain };
  }

  record.cutPending = true;
  delete record.chain;
  // Logs only the record id and a short reason. The task text is never written to the log.
  history.logPipelineEvent(pipelineDir, 'chain-cut-at-queue', { taskId: record.id, reason });
  return { ok: false, reason };
}

module.exports = { planChainAtQueue, parseStepTitles };
