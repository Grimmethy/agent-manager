'use strict';

// draft-validate.js -- extracted from src/local-draft.js ([[hub-task-integration]] node-module decompose).

const { appendHistoryEvent, setHistoryPersistHook } = require('../task-history.js');
const { parseJsonMaybeFenced } = require('../json-fence.js');
const { usesGroupB } = require('./apply-core.js');
const { canonicalizeEdits } = require('./find-canonicalize.js');

function isImplementOutputCompliant(task, implementResponse) {
  // Scoped to sources that actually use groupBJsonInstructions (prompts.js) -- the
  // instruction block this FALSE POSITIVE escape line lives in, and the only shape this
  // gate knows how to validate. A source with its own custom apply() (usesGroupB false --
  // advisoryProse candidate write-ups, product_spec's outline/markdown, etc.) was never
  // asked to produce JSON or a FALSE POSITIVE line in the first place; its own compliant
  // output is prose by design, so there is nothing for this gate to check. Confirmed live:
  // without this scoping, an advisoryProse source's normal "### AC-NNN" candidate
  // write-up and a product_spec_outline's markdown both got misread as non-compliant,
  // triggering a spurious extra implement call.
  if (!usesGroupB(task)) return true;
  const trimmed = (implementResponse || '').trim();
  if (trimmed.includes('FALSE POSITIVE')) return true;
  try {
    const parsed = parseJsonMaybeFenced(trimmed);
    return parsed !== null && parsed !== undefined;
  } catch {
    return false;
  }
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

module.exports = { isImplementOutputCompliant, canonicalizeImplementFinds };
