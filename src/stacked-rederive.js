'use strict';

// Pure re-derive helper for stacked changes that conflict with a base.
//
// This module performs no I/O and has no dependencies. Its result depends only on
// its arguments. Callers are responsible for reading file contents and acting on
// the result. Nothing in the pipeline calls it yet.
//
// Rule (no ancestor content is available, so no three-way merge is attempted):
//   - If the base content equals the task's intended content, the change is
//     already present and resolves cleanly to the task content.
//   - Otherwise the base and the task disagree on this path and the change cannot
//     be applied cleanly. It is reported as unresolved. The base content is never
//     returned as a resolution, and no earlier branch tip is kept.
//
// When unresolved, resolvedContent is '' and callers must check `unresolved`.

function rederiveChange({ basePath, baseContent, taskContent } = {}) {
  if (typeof basePath !== 'string') {
    throw new TypeError('rederiveChange: basePath must be a string');
  }
  if (typeof baseContent !== 'string') {
    throw new TypeError('rederiveChange: baseContent must be a string');
  }
  if (typeof taskContent !== 'string') {
    throw new TypeError('rederiveChange: taskContent must be a string');
  }

  if (baseContent === taskContent) {
    return { resolvedContent: taskContent, unresolved: false };
  }

  return { resolvedContent: '', unresolved: true };
}

module.exports = { rederiveChange };
