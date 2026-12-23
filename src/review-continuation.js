'use strict';

// Continuation classification for the review step. A pass that runs out of turns reports
// category 'continuation' and may carry remainingWork (an array of strings). This module decides
// how such a finding is handled. Pure functions only: no file I/O, no timers, no model calls.
//
// Dispositions:
//   CONTINUATION     -- the pass recorded items; resume with exactly those items.
//   ENUMERATE        -- the pass is incomplete but recorded no items; ask the model to list them.
//   BLOCKED          -- reserved; classifyContinuation never returns it.
//   NOT_CONTINUATION -- an ordinary finding; untouched.

const CONTINUATION = 'continuation';
const ENUMERATE = 'enumerate';
const BLOCKED = 'blocked';
const NOT_CONTINUATION = 'not-continuation';

function cleanItems(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => typeof x === 'string' && x.trim() !== '')
    .map((x) => x);
}

function classifyContinuation(finding) {
  if (!finding || typeof finding !== 'object' || finding.category !== 'continuation') {
    return { disposition: NOT_CONTINUATION, items: [] };
  }
  const items = cleanItems(finding.remainingWork);
  if (items.length > 0) return { disposition: CONTINUATION, items };
  return { disposition: ENUMERATE, items: [] };
}

// A short identifying string for the finding's continuation state. Contains no vote wording.
function signatureFor(disposition, finding) {
  const items = finding && typeof finding === 'object' ? cleanItems(finding.remainingWork) : [];
  return `continuation:${String(disposition)}:items=${items.length}`;
}

function buildContinuationPrompt(items) {
  const list = cleanItems(items);
  const numbered = list.map((x, i) => `${i + 1}. ${x}`).join('\n');
  return [
    'The previous pass ran out of turns before finishing. Resume the work and complete exactly these remaining items, in order:',
    numbered,
    'Do not redo items that are already done. Report when every item is complete.',
  ].join('\n');
}

function buildEnumerationPrompt(specText) {
  return [
    'The previous pass ran out of turns and did not record which work remains.',
    'Read the specification below and list every piece of work that is still outstanding, one item per line.',
    '--- Specification ---',
    String(specText == null ? '' : specText),
  ].join('\n');
}

// Sets task.remainingWork to a copy of items and archives the full list in history.
function recordRemainingWork(task, items, appendHistoryEvent) {
  const list = cleanItems(items);
  task.remainingWork = list.slice();
  appendHistoryEvent(task, 'advisory',
    `remaining work recorded (${list.length} items): ${JSON.stringify(list)}`);
  return list;
}

// Archives the full list in history, then clears task.remainingWork.
function closeRemainingWork(task, appendHistoryEvent) {
  const archived = Array.isArray(task.remainingWork) ? task.remainingWork.slice() : [];
  appendHistoryEvent(task, 'advisory',
    `remaining work closed (${archived.length} items): ${JSON.stringify(archived)}`);
  task.remainingWork = [];
  return archived;
}

module.exports = {
  CONTINUATION,
  ENUMERATE,
  BLOCKED,
  NOT_CONTINUATION,
  classifyContinuation,
  signatureFor,
  buildContinuationPrompt,
  buildEnumerationPrompt,
  recordRemainingWork,
  closeRemainingWork,
};
