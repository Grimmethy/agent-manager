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

// A REQUEST is a task nobody cut out of something else: not a hub piece, not a step of a chain, not a file-decompose parent. A request that is
// too big leaves no hub at all (owner 2026-12-13): its earlier steps are filed as ordinary tasks and the request's own record becomes the last
// step, so whoever filed it keeps following one id, and that id is merged only when the whole chain is.
function isRequest(task) {
  const ctx = (task && task.promptContext) || {};
  return !!task && !task.stacked && !task.decomposeHub && !task.mode && !task.rescopedFromDecompose && !ctx.decomposedFrom;
}

// The fields of the request's record that outlive the cut. Everything a draft or a review wrote is dropped: the last step is drafted fresh.
const KEPT = ['id', 'domain', 'source', 'title', 'promptContext', 'history', 'premiumPriority', 'featureSlug', 'humanQueued', 'createdAt', 'autoDecomposeCount'];

// Turns the request's record into the last step. `piece` is the record queueSubTasks wrote for that step.
function becomeLastStep(task, piece) {
  const request = String((task.promptContext && task.promptContext.rawText) || task.title || '').trim();
  for (const key of Object.keys(task)) if (!KEPT.includes(key)) delete task[key];
  task.promptContext = {
    ...task.promptContext,
    rawText: `${piece.promptContext.rawText}\n\nThe whole request this chain delivers, for context only (the earlier steps are already merged; do what is left of it):\n${request}`,
  };
  if (piece.dependsOn) task.dependsOn = piece.dependsOn;
  if (piece.acceptanceCriteria) task.acceptanceCriteria = piece.acceptanceCriteria;
  if (piece.prerequisiteHubs) task.prerequisiteHubs = piece.prerequisiteHubs;
  task.rescopedFromDecompose = true; // never split again (lib/task-leaf.js)
}

module.exports = { becomeLastStep, isRequest, linkPiece, markSeparate, stepNote };
