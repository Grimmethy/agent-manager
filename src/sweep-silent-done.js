'use strict';

// Read-only detection of silent-done records (Step 5 of 5).
//
// A silent-done record is a task in queue/done/ whose draft is a decompose proposal or a
// question, and that has no build output (no non-empty rawDiff and no 'applied' history
// entry). This module only READS. It never changes or discards a record, and it
// does not fix the code that produced such a record; the completion gate is a separate step.
//
// Premise check (recorded at implementation time): gateCompletion, holdForPrerequisite and
// excludeExistingParts have no hits under src/ on this checkout, so this module does not
// import from earlier steps. Draft type is read from `adhocResolution` (set to 'decompose'
// in src/agentic-draft-common.js) or `draftType === 'question'`.
//
// Nothing calls this module yet. Wiring to the feature manager is left to a later step.

const fs = require('fs');
const path = require('path');

function draftKind(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return 'malformed';
  if (record.__unreadable) return 'malformed';
  if (record.adhocResolution === 'decompose') return 'decompose';
  if (record.adhocResolution === 'question' || record.draftType === 'question') return 'question';
  return 'other';
}

function hasBuildOutput(record) {
  if (typeof record.rawDiff === 'string' && record.rawDiff.trim()) return true;
  const history = Array.isArray(record.history) ? record.history : [];
  return history.some((ev) => ev && ev.stage === 'applied');
}

// Pure. Returns { silent: [taskId], unknown: [{ id, reason }] }.
// A malformed record is reported as unknown with its id (or its index when it has no id),
// so it is never dropped silently.
function classifySilentDone(records) {
  const silent = [];
  const unknown = [];
  (Array.isArray(records) ? records : []).forEach((rec, index) => {
    const id = rec && typeof rec.id === 'string' && rec.id ? rec.id : `#${index}`;
    const kind = draftKind(rec);
    if (kind === 'malformed') {
      unknown.push({ id, reason: 'record is not a readable task object' });
      return;
    }
    if (kind !== 'decompose' && kind !== 'question') return;
    if (hasBuildOutput(rec)) return;
    silent.push(id);
  });
  return { silent, unknown };
}

// Pure. Returns the ids of silent-done records (decompose or question draft, no build output).
function findSilentDone(records) {
  return classifySilentDone(records).silent;
}

// Reads queue/done/*.json under the caller-supplied pipelineDir. Read-only: it only lists
// the directory and reads each file. An unparseable file becomes a malformed entry.
function readDoneRecords(pipelineDir) {
  const dir = path.join(pipelineDir, 'queue', 'done');
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  return names.sort().map((name) => {
    const fallbackId = name.slice(0, -'.json'.length);
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data) && !data.id) data.id = fallbackId;
      return data;
    } catch {
      return { id: fallbackId, __unreadable: true };
    }
  });
}

// Lists silent-done records in <pipelineDir>/queue/done/. Returns { silent, unknown }.
function listSilentDone(pipelineDir) {
  return classifySilentDone(readDoneRecords(pipelineDir));
}

module.exports = { findSilentDone, classifySilentDone, listSilentDone };
