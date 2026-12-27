'use strict';

// Every plan call's prompt, reply and model, so a prompt fix can be tried on real cases (src/plan-reask.js).
//
// 2026-12-21: a first-pass fix that changed the plan prompt could not be replayed, because neither the prompts nor the send-back replies were kept
// (7 of 25 records of the group had no stored reply). The reply, model and prompt version go on the attempt record (attempt.planCalls, the reply cut at
// the existing response cap). The whole prompt and reply are too big for a task record, so they go into the existing trajectory store
// (src/trajectory.js: gzip files under <pipelineDir>/instances/trajectories/<task>/, pruned after its retention window).
// A call whose text could not be kept says so on its own entry (stored: false / promptStored: false, with why). Nothing here can fail a plan.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { writeTrajectory } = require('./trajectory.js');
const { RESPONSE_TEXT_CAP } = require('./draft-attempt-record.js');

// The files that word the plan prompt. Their content at load time is the prompt version: it changes with the wording and never needs a hand bump.
const PROMPT_FILES = ['prompts.js', 'plan-reply.js', 'plan-principles.js'];

function hashOf(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 12);
}

function computePromptVersion(files = PROMPT_FILES.map((f) => path.join(__dirname, f))) {
  try {
    return hashOf(files.map((f) => fs.readFileSync(f, 'utf8')).join('\n'));
  } catch (_) {
    return 'unknown';
  }
}

const PROMPT_VERSION = computePromptVersion();

function cutReply(text) {
  if (text.length <= RESPONSE_TEXT_CAP) return text;
  return `${text.slice(0, RESPONSE_TEXT_CAP)}\n... [truncated ${text.length - RESPONSE_TEXT_CAP} more chars]`;
}

// info: { pipelineDir, taskId, source, kind, prompt, result, error, model, local, temperature, numPredict, think, allowEmpty, startedMs }.
// Returns the entry pushed on attempt.planCalls, or null when there is no attempt record to put it on.
function recordPlanCall(attempt, info, { write = writeTrajectory } = {}) {
  if (!attempt || typeof attempt !== 'object') return null;
  attempt.planCalls = Array.isArray(attempt.planCalls) ? attempt.planCalls : [];
  const n = attempt.planCalls.length + 1;
  const entry = { n, kind: info.kind, promptVersion: PROMPT_VERSION };
  attempt.planCalls.push(entry);
  try {
    Object.assign(entry, {
      promptHash: hashOf(info.prompt),
      model: (info.result && info.result.model) || info.model || null,
      local: !!info.local,
    });
    if (info.error) entry.error = String((info.error && info.error.message) || info.error).slice(0, 300);
    if (info.result && info.result.degenerate) entry.degenerate = String(info.result.degenerate);
    const reply = info.result ? info.result.response : null;
    if (typeof reply === 'string') {
      entry.replyChars = reply.length;
      entry.reply = cutReply(reply);
      entry.stored = true;
    } else {
      entry.stored = false;
      entry.why = info.error ? 'the call failed, there is no reply' : 'the call returned no reply text';
    }
    const startedMs = info.startedMs || Date.now();
    const file = write(info.pipelineDir, {
      version: 1,
      taskId: info.taskId || null,
      stage: `plan-a${attempt.attemptNo || 0}-${n}`,
      source: info.source || null,
      model: entry.model,
      startedAt: new Date(startedMs).toISOString(),
      planCall: {
        kind: entry.kind, promptVersion: entry.promptVersion, local: entry.local,
        temperature: info.temperature, numPredict: info.numPredict, think: info.think, allowEmpty: info.allowEmpty, tools: !!info.tools,
      },
      messages: [
        { role: 'user', content: String(info.prompt) },
        { role: 'assistant', content: typeof reply === 'string' ? reply : '' },
      ],
    });
    entry.promptStored = !!file;
    if (file) entry.file = path.basename(file);
    else entry.promptWhy = 'the prompt file was not written (trajectory store off or unwritable)';
  } catch (err) {
    if (!entry.stored) entry.stored = false;
    entry.promptStored = false;
    entry.why = `not stored: ${String((err && err.message) || err).slice(0, 200)}`;
  }
  return entry;
}

module.exports = { recordPlanCall, computePromptVersion, PROMPT_VERSION, PROMPT_FILES };
