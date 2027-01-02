'use strict';

const { parseDiffFiles, isTestPath } = require('./review-inert');

// The unit's declared consumer: promptContext.consumer, a non-empty string naming the unit that will call the addition. Null when none is declared.
function declaredConsumer(task) {
  const c = task && task.promptContext && task.promptContext.consumer;
  return typeof c === 'string' && c.trim() ? c.trim() : null;
}

function inertAdditionBlock(task, { addedFiles, hubChild, findCallers, env, onDeclaredConsumer } = {}) {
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
    // A caller counts whether it is an existing file or another addition in the same diff.
    const remaining = Array.from(callers).filter((c) => !isTestPath(c) && !/\.md$/i.test(c));
    if (remaining.length === 0) unreferenced.push(file);
  }
  if (!unreferenced.length) return '';
  const consumer = declaredConsumer(task);
  if (consumer) {
    // A declared consumer exempts the new units: the review passes and the caller records the consumer in an advisory line.
    if (typeof onDeclaredConsumer === 'function') onDeclaredConsumer(consumer, unreferenced);
    return '';
  }
  return 'Blocked: unreferenced addition with no caller: ' + unreferenced.join(', ') + '. '
    + unreferenced.map((u) => `unit ${u} is added but nothing calls it and no consumer is declared`).join('; ');
}

module.exports = { inertAdditionBlock, declaredConsumer };
