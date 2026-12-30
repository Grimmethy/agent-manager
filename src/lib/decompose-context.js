'use strict';

// decompose-context.js -- shared readers for the decompose-context shape. Pure: no requires,
// no I/O, so any gate can import it without a cycle.

/**
 * Whether a task carries any decompose context: it was split off a larger feature by a
 * decompose pass (promptContext.decomposedFrom), or it was re-scoped down from a decompose
 * (rescopedFromDecompose). Truthiness, not a strict `=== true` test: any set value counts.
 *
 * Shape contract: the single shape this helper reads is
 * `decomposedFrom.pieces[].scopeLines` (on task.promptContext), plus the second marker
 * `task.rescopedFromDecompose`. Callers must use this helper, not the raw fields.
 *
 * @param {object|null|undefined} task
 * @returns {boolean}
 */
function hasDecomposeContext(task) {
  return !!(task && task.promptContext && task.promptContext.decomposedFrom) ||
    !!(task && task.rescopedFromDecompose);
}

/**
 * The decomposed pieces of a task, as recorded on task.promptContext.decomposedFrom.pieces.
 * Each piece carries its own `scopeLines`. Returns [] when the task has no pieces.
 *
 * Shape contract: `decomposedFrom.pieces[].scopeLines` (on task.promptContext) is the single
 * shape this reader returns. The value is returned as-is when present; callers must guard
 * against a non-array.
 *
 * @param {object|null|undefined} task
 * @returns {Array<{scopeLines: *}>|*}
 */
function getDecomposePieces(task) {
  return task?.promptContext?.decomposedFrom?.pieces ?? [];
}

module.exports = { hasDecomposeContext, getDecomposePieces };
