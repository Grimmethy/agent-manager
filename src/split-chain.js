'use strict';

// How the pieces of a split are linked (owner 2026-12-13: a split is a chain of separate tasks, not a hub on one shared branch).
// Each step has its own branch and depends on the step before it, so it is claimed only after that step is merged into main. A shared
// branch is kept only when the task being split is itself a piece of a hub that already has one: open hubs finish as they were built.

function stepNote(step, total) {
  return `\n\nStep ${step} of ${total} of a chain. This step is merged into main on its own before the next one starts, so main must work with this step and the ones before it only: add the new thing first, move callers to it, remove the old thing last.`;
}

// Links one piece record. `prevId` is the step before it (null for the first). Returns true when the piece is a separate step.
function linkPiece(record, { nested, branch, seq, total, step, steps, prevId }) {
  if (prevId) record.dependsOn = [prevId];
  if (nested) {
    record.stacked = { branch, seq, total };
    return false;
  }
  // Before a closing `Files:` line, which stays the last line of the step's text.
  record.promptContext.rawText = record.promptContext.rawText.replace(/(\nFiles:[^\n]*)?\s*$/i, (_, files) => stepNote(step, steps) + (files || ''));
  return true;
}

// The record of a split task whose steps are separate: the coordinator counts a step only once it is merged (`decomposeHub`).
function markSeparate(parentTask) {
  if (parentTask) parentTask.decomposeHub = true;
}

module.exports = { linkPiece, markSeparate, stepNote };
