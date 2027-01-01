'use strict';

// Closes a stalled-task or verdict question the owner holds once its task has ended: merged, abandoned or a no-op AFTER the question was
// asked. The lanes' moved-on check (question-handler.js) runs at a claim, and a question the owner holds is never claimed again. Called by
// src/stalled-task-question.js on each pass over the queue events: no timer, no model call, and nothing is answered.
const realFs = require('node:fs');
const path = require('node:path');
const questions = require('./question.js');

const TITLES = ['Stalled critical task: ', 'Verdict on critical task: '];
const ENDED = ['merged', 'abandoned', 'noop'];
const LIVE = ['adhoc', 'pending', 'blocked', 'needs-clarification', 'review', 'approved', 'coordinating', 'awaiting-confirm'];

function readJson(fs, file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function names(fs, dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

// The finished record of a task: null while any live folder still has it, or when it is in no done folder.
function endedRecord(fs, pipelineDir, id) {
  const queue = path.join(pipelineDir, 'queue');
  const file = `${id}.json`;
  const lanes = names(fs, path.join(queue, 'drafting')).map((lane) => path.join('drafting', lane));
  if ([...LIVE, 'drafting', ...lanes].some((folder) => fs.existsSync(path.join(queue, folder, file)))) return null;
  const done = path.join(queue, 'done');
  if (fs.existsSync(path.join(done, file))) return readJson(fs, path.join(done, file));
  const archive = names(fs, done).filter((n) => n.startsWith('_archived')).find((n) => fs.existsSync(path.join(done, n, file)));
  return archive ? readJson(fs, path.join(done, archive, file)) : null;
}

// How and when the task ended: { how, at } in milliseconds, or null when it has not (a done record that still waits for its merge).
function ending(record) {
  const how = record && (record.mergedAt ? 'merged' : record.terminalDisposition);
  if (!ENDED.includes(how)) return null;
  const times = [record.mergedAt, ...(Array.isArray(record.history) ? record.history : []).filter((e) => e && ENDED.includes(e.stage)).map((e) => e.at)]
    .map((t) => Date.parse(t)).filter(Number.isFinite);
  return times.length ? { how, at: Math.max(...times) } : null;
}

// The task a question is about: its snapshot, else the body lines a verdict question carries.
function taskOf(record) {
  const stalled = record.question.stalledTask || {};
  const body = String((record.promptContext && record.promptContext.rawText) || '');
  const line = (label) => (body.match(new RegExp(`^${label}: (.+)$`, 'm')) || [])[1];
  return { id: stalled.id || line('Task'), pipelineDir: line('Project folder') || stalled.project };
}

// Returns the ids of the questions it closed.
function closeSettled(homeDir, { fs = realFs, log = (m) => console.error(m) } = {}) {
  const dir = path.join(homeDir, 'queue', 'questions');
  const closed = [];
  for (const name of names(fs, dir).filter((n) => n.startsWith('question-') && n.endsWith('.json'))) {
    const file = path.join(dir, name);
    const record = readJson(fs, file);
    const q = record && record.question;
    if (!q || q.state !== 'waiting' || q.holder !== 'owner' || !TITLES.some((t) => String(record.title).startsWith(t))) continue;
    try {
      const { id, pipelineDir } = taskOf(record);
      if (!id || !/^[\w.-]+$/.test(id) || !pipelineDir) continue;
      const end = ending(endedRecord(fs, pipelineDir, id));
      // A verdict or stall raised about a task that had already ended is news, not a leftover: it stays.
      if (!end || !(end.at > Date.parse(q.filedAt))) continue;
      questions.closeEnded(record, { how: end.how });
      questions.place(homeDir, record, file);
      log(`stalled-task-question: ${record.id} closed: ${id} ${end.how} after it was asked`);
      closed.push(record.id);
    } catch (e) {
      log(`stalled-task-question: ${record.id} not closed (${e.message}); it is looked at again on the next event`);
    }
  }
  return closed;
}

module.exports = { closeSettled };
