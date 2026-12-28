'use strict';

// Files one waiting design-question record for a task parked on a design question (chain step 3 of 4). The caller (step 4) decides
// what to do with the result. This module never throws: every failure comes back as { ok: false, error }.
//
// dirs: the pipeline dir (the one that holds queue/). The waiting folders read here are queue/pending, queue/questions and queue/blocked.
// questionOpts: optional options for fileQuestion (defaults to { pipelineDir: dirs }).
//
// Results:
//   { ok: true, filed: false, reason: 'not-design-question' }  the blocker is not a design question; nothing touched
//   { ok: true, filed: false, reason: 'already-filed' }        a waiting record with the same key exists; nothing filed
//   { ok: true, filed: true, id }                              one record filed
//   { ok: false, error }                                       nothing filed; the caller writes a file-failed row and leaves the task parked

const fs = require('fs');
const path = require('path');
const { fileQuestion } = require('./question.js');

const DESIGN_QUESTION = 'design-question';
const SOURCE = 'role_question';
const WAITING_FOLDERS = ['pending', 'questions', 'blocked'];

const fail = (error) => ({ ok: false, error });

// Every record in the waiting folders. A folder that does not exist yet holds nothing. A file that cannot be read or parsed throws,
// so the caller sees a failure rather than a possible duplicate.
function waitingRecords(dirs) {
  const found = [];
  for (const folder of WAITING_FOLDERS) {
    const dir = path.join(dirs, 'queue', folder);
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      found.push(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')));
    }
  }
  return found;
}

// The key: stalledTask.id plus stalledTask.lastHistoryAt, on a waiting question of the same kind.
function sameKey(record, stalledTask) {
  if (!record || record.source !== SOURCE || !record.question || record.question.state !== 'waiting') return false;
  const st = record.question.stalledTask;
  return Boolean(st) && st.id === stalledTask.id && st.lastHistoryAt === stalledTask.lastHistoryAt;
}

function fileDesignQuestion({ stalledTask, blockerType, dirs, questionOpts } = {}) {
  if (blockerType !== DESIGN_QUESTION) return { ok: true, filed: false, reason: 'not-design-question' };
  try {
    if (!stalledTask || typeof stalledTask !== 'object' || !stalledTask.id) return fail('stalledTask.id is required');
    if (!('lastHistoryAt' in stalledTask) || stalledTask.lastHistoryAt === undefined) return fail('stalledTask.lastHistoryAt is required');
    if (typeof dirs !== 'string' || !dirs.trim()) return fail('dirs is required');
    if (waitingRecords(dirs).some((record) => sameKey(record, stalledTask))) return { ok: true, filed: false, reason: 'already-filed' };
    const record = fileQuestion(
      {
        fromRole: 'developer',
        title: `Design question for ${stalledTask.id}`,
        body: typeof stalledTask.reason === 'string' && stalledTask.reason.trim() ? stalledTask.reason : 'Task parked on a design question.',
        stalledTask,
      },
      questionOpts || { pipelineDir: dirs },
    );
    return { ok: true, filed: true, id: record.id };
  } catch (e) {
    return fail(e && e.message ? e.message : String(e));
  }
}

module.exports = { fileDesignQuestion };
