'use strict';

// plan-cite.js -- extracted from src/local-draft.js ([[hub-task-integration]] node-module decompose).

const { appendHistoryEvent, setHistoryPersistHook } = require('../task-history.js');
const { canonicalizeEdits } = require('./find-canonicalize.js');

function withCitedPrinciples(principles, text) {
  return principles.length ? `## Principles\n${principles.map((p) => `${p.id}: ${p.answer}`).join('\n')}\n\n${text}` : text;
}

function canonicalizeImplementFinds(task) {
  try {
    const canon = canonicalizeEdits(task.implementResponse, task.promptContext && task.promptContext.fetchedFiles);
    if (!canon.changed) return;
    task.implementResponse = canon.text;
    appendHistoryEvent(task, 'advisory', `canonicalized ${canon.fixes.length} find string(s) to the file's real typography: ${canon.fixes.map((f) => `${f.file} (${f.changedChars} char(s))`).join(', ')}`);
  } catch (e) {
    console.warn('[local-draft] find canonicalization failed (advisory):', (e && e.message) || e);
  }
}

module.exports = { withCitedPrinciples, canonicalizeImplementFinds };
