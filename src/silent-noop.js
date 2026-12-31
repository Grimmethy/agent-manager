'use strict';

// Silent noop: a done record that says 'noop' for an adhoc draft although nothing was built
// (no branch, no mergedAt, no diff) and the model never claimed 'no-changes-needed'.
// Found 2026-11-16 (three node-code-sync pieces whose dependents were released on top of code
// that did not exist) and again 2026-12-06 (a review-BLOCKED premium fix with adhocResolution
// 'needs-human-decision' was applied as 'adhoc agentic draft produced no diff' and moved to done).
// Such a record must not release dependents (task-sources.js isDependencySatisfied) or hub
// siblings (hub-priority.js). Other domains (default, deep_dive, brain_dump_sort, ...) produce
// no code by design: their noops stay resolved.
//
// Leaf module: no requires, so task-sources.js and hub-priority.js can both use it.

const CODE_DOMAINS = new Set(['adhoc', 'derived_task']);

function isSilentNoop(record) {
  if (!record || typeof record !== 'object') return false;
  if (record.terminalDisposition !== 'noop') return false;
  if (record.domain && !CODE_DOMAINS.has(record.domain)) return false;
  if (record.adhocResolution === 'no-changes-needed') return false;
  if (record.branch || record.mergedAt) return false;
  if (typeof record.rawDiff === 'string' && record.rawDiff.trim() !== '') return false;
  // A done record stamped by the built-elsewhere route (builtElsewhere.commit = a non-empty string) names the commit that built it: resolved.
  if (record.builtElsewhere && typeof record.builtElsewhere === 'object' && typeof record.builtElsewhere.commit === 'string' && record.builtElsewhere.commit.trim() !== '') return false;
  // Only a noop that a DRAFT produced is silent: the draft named its resolution, or apply wrote its
  // 'no diff' / 'outcome=unclassified' row. A record marked done by hand through the dashboard's /done
  // route (or the builtElsewhere stamp, checked above) carries neither and keeps releasing its dependents (no code is coming from it, by a person's word, or the commit that built it is named).
  if (record.adhocResolution === 'implemented' || record.adhocResolution === 'needs-human-decision') return true;
  const history = Array.isArray(record.history) ? record.history : [];
  return history.some((h) => h && typeof h.detail === 'string' && /produced no diff|outcome=unclassified|nothing landed/.test(h.detail));
}

// The newest review verdict in a record's history: 'approved', 'blocked', or null when the
// history holds neither. A record whose newest verdict is 'blocked' was refused by review and
// must not be applied.
function newestReviewVerdict(record) {
  const history = record && Array.isArray(record.history) ? record.history : [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const h = history[i];
    if (!h) continue;
    if (h.stage === 'approved' || h.stage === 'blocked') return { verdict: h.stage, detail: typeof h.detail === 'string' ? h.detail : '' };
  }
  return null;
}

module.exports = { isSilentNoop, newestReviewVerdict, CODE_DOMAINS };
