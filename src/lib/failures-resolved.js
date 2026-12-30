// Resolved marks for failure causes (the dashboard Failures tab).
// Stored as one JSON object {cause: {resolvedAt, note, fixTaskId?}} at
// ~/.local/state/agent-manager/failures-resolved.json, next to the friction ledger.
// readFailures spans several projects, so there is no single pipelineDir to hold it.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CATEGORIES } = require('./failure-reader');

const DEFAULT_MARKS_PATH = path.join(os.homedir(), '.local', 'state', 'agent-manager', 'failures-resolved.json');
// 'unclassified' is the reader's fallback cause (not in CATEGORIES) and can be marked too.
const KNOWN_CAUSES = new Set([...CATEGORIES.map(([cause]) => cause), 'unclassified']);

function readMarks(marksPath = DEFAULT_MARKS_PATH) {
  let text;
  try { text = fs.readFileSync(marksPath, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  const parsed = JSON.parse(text);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function writeMark(marksPath, cause, { note = '', fixTaskId } = {}) {
  if (!KNOWN_CAUSES.has(cause)) throw new Error(`unknown failure cause: ${cause}`);
  const marks = readMarks(marksPath);
  const mark = { resolvedAt: new Date().toISOString(), note: String(note || '') };
  const fix = fixTaskId === undefined || fixTaskId === null ? '' : String(fixTaskId).trim();
  if (fix) mark.fixTaskId = fix;
  marks[cause] = mark;
  fs.mkdirSync(path.dirname(marksPath), { recursive: true });
  const tmp = `${marksPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(marks, null, 2) + '\n');
  fs.renameSync(tmp, marksPath);
  return mark;
}

module.exports = { readMarks, writeMark, DEFAULT_MARKS_PATH, KNOWN_CAUSES };
