'use strict';

const { parseDiffFiles, isTestPath } = require('./review-inert');

function inertAdditionBlock(task, { addedFiles, hubChild, findCallers, env } = {}) {
  const environment = env || process.env;
  if (environment.AGENT_MANAGER_INERT_ADDITION_BLOCK === 'false') return '';
  if (hubChild) return '';
  const added = addedFiles instanceof Set ? addedFiles : new Set(addedFiles || []);
  const changed = parseDiffFiles(task && task.rawDiff).filter((f) => !f.isDeleted && !f.isRename);
  if (changed.some((f) => !added.has(f.file))) return '';
  const unreferenced = [];
  for (const entry of changed) {
    const file = entry.file;
    if (isTestPath(file) || /\.md$/i.test(file)) continue;
    let callers;
    try {
      callers = findCallers(file) || [];
    } catch (err) {
      return 'caller search failed for ' + file + ': ' + (err && err.message ? err.message : String(err));
    }
    const remaining = Array.from(callers).filter((c) => !added.has(c) && !isTestPath(c) && !/\.md$/i.test(c));
    if (remaining.length === 0) unreferenced.push(file);
  }
  if (unreferenced.length) return 'Blocked: unreferenced addition with no caller: ' + unreferenced.join(', ');
  return '';
}

module.exports = { inertAdditionBlock };
