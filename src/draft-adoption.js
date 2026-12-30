'use strict';

// Wok-side adoption of undeliverable drafts (step 2 of 3). A node whose finished draft could not be delivered (wok's original had moved on, HTTP 409
// 'no original record for this task') posts a notice to POST /undeliverable in src/package-intake-server.js. This module decides what wok does with it:
//   needs-clarification, blocked or done -> a new reviewable task carrying the diff and a link to the original (filed by the caller's fileTask, queueAdhocTask in the route);
//   no original record -> a 'dropped' ledger entry with the reason; the draft is never deleted (it stays in the node's outbox);
//   any other status -> a 'skipped' ledger entry with the reason, so every dismissal leaves an audit line.
// Every outcome is written to queue/draft-adoption/ledger.json under the intake pipeline, keyed on task id plus draft sha, so a repeated notice files nothing new.
// The diff goes only into the filed task's description; it is not stored in the ledger or logged.
// Written in JavaScript, as the rest of src/ (the intake server it is called from is JavaScript, src/package-intake-server.js).

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('./atomic-write.js');

const ADOPTABLE = new Set(['needs-clarification', 'blocked', 'done']);
const TASK_ID_RE = /^[A-Za-z0-9._-]{1,200}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

// Why a notice is refused (its shape), or '' when it is fine.
function validateNotice(notice) {
  if (!notice || typeof notice !== 'object') return 'notice is not an object';
  if (typeof notice.taskId !== 'string' || !TASK_ID_RE.test(notice.taskId)) return 'taskId is not valid';
  if (typeof notice.draftSha !== 'string' || !SHA_RE.test(notice.draftSha)) return 'draftSha must be a 64-char hex string';
  if (typeof notice.reason !== 'string') return 'reason must be a string';
  if (typeof notice.diff !== 'string') return 'diff must be a string';
  return '';
}

function ledgerPath(pipelineDir) {
  return path.join(pipelineDir, 'queue', 'draft-adoption', 'ledger.json');
}

// The ledger so far; a missing file is an empty ledger, an unreadable one throws (so the notice is retried, never silently re-filed).
function readLedger(file) {
  if (!fs.existsSync(file)) return {};
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('draft-adoption ledger is not an object');
  return parsed;
}

// Adopts one undeliverable-draft notice.
//   opts.pipelineDir      the intake pipeline (holds the ledger)
//   opts.originalStatus   the original record's status, or null/undefined when there is no original
//   opts.originalFile     path of the original record (the link in the filed task)
//   opts.fileTask         ({title, description}) => {taskId}; called only for an adoptable status
//   opts.now              clock (ms), for the ledger timestamp
// Returns {outcome: 'invalid'|'duplicate'|'filed'|'dropped'|'skipped', taskId, detail, filedTaskId?}.
function adoptUndeliverable(notice, opts = {}) {
  const why = validateNotice(notice);
  if (why) return { outcome: 'invalid', taskId: notice && notice.taskId, detail: why };
  const { pipelineDir, originalStatus, originalFile, fileTask, now = () => Date.now() } = opts;
  const taskId = notice.taskId;
  const key = `${taskId}:${notice.draftSha}`;
  const file = ledgerPath(pipelineDir);
  const ledger = readLedger(file);
  if (ledger[key]) return { outcome: 'duplicate', taskId, detail: `already ${ledger[key].outcome}; nothing filed`, previous: ledger[key].outcome };

  let entry;
  if (originalStatus === null || originalStatus === undefined) {
    entry = { outcome: 'dropped', detail: `no original record for ${taskId}; the draft is kept on the node and not deleted` };
  } else if (ADOPTABLE.has(originalStatus)) {
    const description = [
      `Adopt the finished draft of ${taskId}, which could not be delivered because its original is ${originalStatus}.`,
      `Original record: ${originalFile || '(unknown path)'}.`,
      `Draft sha: ${notice.draftSha}.`,
      `Node ${notice.nodeId || '(unknown)'} reported: ${notice.reason}`,
      '',
      'Diff:',
      notice.diff,
    ].join('\n');
    const filed = fileTask({ title: `Adopt undeliverable draft of ${taskId} (original ${originalStatus})`, description });
    entry = { outcome: 'filed', detail: `filed as ${filed.taskId}`, filedTaskId: filed.taskId };
  } else {
    entry = { outcome: 'skipped', detail: `original is ${originalStatus}; only needs-clarification, blocked or done are adopted` };
  }

  ledger[key] = { ...entry, taskId, draftSha: notice.draftSha, at: new Date(now()).toISOString() };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomicSync(file, ledger);
  return { outcome: entry.outcome, taskId, detail: entry.detail, ...(entry.filedTaskId ? { filedTaskId: entry.filedTaskId } : {}) };
}

module.exports = { adoptUndeliverable, validateNotice, ADOPTABLE };
