'use strict';

// manager-check.js -- the dev manager's check of one finished piece. onPieceFinished reads the task's done record and writes managerCheck: { done, missing } onto it.
// It is called from the branch_merged handler (pass() in src/stalled-task-question.js). It sets no timer and changes no other field of the record.

const path = require('path');
const realFs = require('fs');

const NO_CRITERIA = 'no acceptance criteria on the record';
// A test file a criterion names: a JS/TS test, a Python test_*.py or *_test.py.
const TEST_FILE = /[\w./-]*(?:\.test\.[cm]?[jt]s|_test\.py|\btest_\w*\.py)/g;

function doneRecordPath(fs, pipelineDir, taskId) {
  const folders = [path.join(pipelineDir, 'queue', 'done'), path.join(pipelineDir, 'queue', 'done', '_archived_no_action')];
  for (const folder of folders) {
    const file = path.join(folder, `${taskId}.json`);
    if (fs.existsSync(file)) return file;
  }
  throw new Error(`done record for ${taskId} is missing`);
}

function readRecord(fs, file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { throw new Error(`done record ${file} cannot be read: ${e.message}`); }
  let rec;
  try { rec = JSON.parse(raw); } catch (e) { throw new Error(`done record ${file} is not JSON: ${e.message}`); }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) throw new Error(`done record ${file} is not a JSON object`);
  return rec;
}

// promptContext.acceptanceCriteria wins when present; otherwise the record's own list.
function criteriaOf(rec) {
  const pc = rec.promptContext;
  if (pc && Array.isArray(pc.acceptanceCriteria)) return pc.acceptanceCriteria.map(String);
  return Array.isArray(rec.acceptanceCriteria) ? rec.acceptanceCriteria.map(String) : [];
}

function passedFilesOf(rec) {
  const ev = rec.executedVerification;
  const tests = ev && ev.tests;
  return tests && Array.isArray(tests.passedFiles) ? tests.passedFiles : [];
}

// A criterion is covered only when it names at least one test file and every file it names passed.
function missingOf(criteria, passed) {
  return criteria.filter((text) => {
    const files = text.match(TEST_FILE) || [];
    return !files.length || !files.every((f) => passed.includes(f));
  });
}

function onPieceFinished({ pipelineDir, taskId, fs = realFs } = {}) {
  const file = doneRecordPath(fs, pipelineDir, taskId);
  const rec = readRecord(fs, file);
  const criteria = criteriaOf(rec);
  const missing = criteria.length ? missingOf(criteria, passedFilesOf(rec)) : [NO_CRITERIA];
  const managerCheck = { done: criteria.length > 0 && missing.length === 0, missing };
  rec.managerCheck = managerCheck;
  try { fs.writeFileSync(file, `${JSON.stringify(rec, null, 2)}\n`); } catch (e) { throw new Error(`done record ${file} cannot be written: ${e.message}`); }
  return managerCheck;
}

module.exports = { onPieceFinished, NO_CRITERIA };
