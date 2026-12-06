'use strict';

// Build repo_examination tasks for prior-art rows with disposition use or adapt.
//   buildExamTasks({ feature, rows, openTasks, analysisDir }) -> [{ key, mode, title, rawText }]
// Each row is keyed by <owner>-<repo>. A row is skipped when an open repo_examination task
// with that key exists, or when <analysisDir>/<key>.md already lists the feature. When that
// file exists without the feature, the task is mode 'coverage-only'. analysisDir is always a
// caller argument; nothing here hard-codes a path. Only the per-repo analysis file is read.

const fs = require('node:fs');
const path = require('node:path');

// Queue states that count as open for dedupe (same set as size-refactor-filer).
const OPEN_STATES = new Set([
  'adhoc', 'pending', 'drafting', 'review', 'approved', 'awaiting-confirm',
  'blocked', 'needs-clarification', 'coordinating',
]);

const MARKER_PREFIX = '[repo-examination:';
const MARKER_SUFFIX = ']';
const EXAM_DISPOSITIONS = new Set(['use', 'adapt']);

function keyOf(row) {
  return `${row.owner}-${row.repo}`;
}

// Keys claimed by open repo_examination tasks, read from the marker in title or rawText.
function claimedKeys(openTasks) {
  const claimed = new Set();
  for (const task of openTasks || []) {
    if (task.state && !OPEN_STATES.has(task.state)) continue;
    const rawText = (task.promptContext && task.promptContext.rawText) || '';
    for (const text of [task.title || '', rawText]) {
      let i = 0;
      while ((i = text.indexOf(MARKER_PREFIX, i)) !== -1) {
        const start = i + MARKER_PREFIX.length;
        const end = text.indexOf(MARKER_SUFFIX, start);
        if (end === -1) break;
        claimed.add(text.slice(start, end));
        i = end + MARKER_SUFFIX.length;
      }
    }
  }
  return claimed;
}

// Returns the analysis file text, or null when the file does not exist.
function readAnalysis(analysisDir, key) {
  if (!analysisDir) return null;
  try {
    return fs.readFileSync(path.join(analysisDir, `${key}.md`), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function buildRawText(feature, key, row, mode) {
  const lines = [];
  lines.push('WHY');
  lines.push(`Prior-art row ${key} (${row.disposition}) needs a hands-on examination for feature ${feature}.`);
  lines.push('');
  lines.push('WANTED');
  if (mode === 'coverage-only') {
    lines.push(`Extend the existing analysis file for ${key} so it covers feature ${feature}. Leave the rest of the file as it is.`);
  } else {
    lines.push(`Examine ${key} against feature ${feature} and write the result to the analysis file for ${key}.`);
  }
  lines.push('');
  lines.push('ACCEPTANCE');
  lines.push(`The analysis file for ${key} lists feature ${feature}.`);
  lines.push('');
  return lines.join('\n');
}

function buildExamTasks({ feature, rows, openTasks, analysisDir } = {}) {
  const claimed = claimedKeys(openTasks);
  const seen = new Set();
  const tasks = [];
  for (const row of rows || []) {
    if (!EXAM_DISPOSITIONS.has(row.disposition)) continue;
    const key = keyOf(row);
    if (seen.has(key) || claimed.has(key)) continue;
    seen.add(key);
    const text = readAnalysis(analysisDir, key);
    let mode = 'full';
    if (text !== null) {
      if (text.includes(feature)) continue;
      mode = 'coverage-only';
    }
    const marker = MARKER_PREFIX + key + MARKER_SUFFIX;
    const title = mode === 'coverage-only'
      ? `Coverage for ${feature} in ${key} ${marker}`
      : `Examine ${key} for ${feature} ${marker}`;
    tasks.push({ key, mode, title, rawText: buildRawText(feature, key, row, mode) });
  }
  return tasks;
}

module.exports = { buildExamTasks, keyOf };
