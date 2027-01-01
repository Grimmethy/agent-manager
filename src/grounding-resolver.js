'use strict';

// Shared grounding resolver (step 1 of 3).
// resolveGrounding(task) -> { source, content } is the single source of the
// grounding text for a task. For adhoc tasks the content is the task's own
// ask, read from promptContext.rawText, which is the text the drafter's
// prompt builder (src/local-agentic-write-draft.js, buildWriteAgenticPromptBase)
// reads. Adhoc is identified by kind === 'adhoc' or domain === 'adhoc', because
// adhoc tasks carry domain 'adhoc' and kind can be another value such as 'friction'.
//
// Unknown kinds and a missing, empty or non-string rawText throw a named error,
// so no caller receives an empty grounding silently. No state is stored and no
// file is written. Nothing else is exported.

function fail(message) {
  const err = new Error(message);
  err.name = 'GroundingResolverError';
  throw err;
}

function resolveGrounding(task) {
  if (!task || typeof task !== 'object') {
    fail('resolveGrounding: task must be an object');
  }
  const isAdhoc = task.kind === 'adhoc' || task.domain === 'adhoc';
  if (!isAdhoc) {
    fail(`resolveGrounding: unknown kind "${task.kind}" (domain "${task.domain}")`);
  }
  const ctx = task.promptContext;
  if (!ctx || typeof ctx !== 'object') {
    fail('resolveGrounding: adhoc task has no promptContext');
  }
  let rawText = ctx.rawText;
  if (rawText === undefined || rawText === null || rawText === '') {
    // Fall back to the task's own ask. The non-adhoc branch above already threw,
    // so this path is only reached for adhoc tasks.
    const fallback = [task.prompt, task.spec].find((v) => typeof v === 'string' && v !== '');
    if (fallback === undefined) {
      fail('resolveGrounding: adhoc task promptContext.rawText is missing or empty and the task has no prompt or spec text');
    }
    rawText = fallback;
  }
  if (typeof rawText !== 'string') {
    fail('resolveGrounding: adhoc task promptContext.rawText must be a string');
  }
  return { source: 'promptContext.rawText', content: rawText };
}

module.exports = { resolveGrounding };
