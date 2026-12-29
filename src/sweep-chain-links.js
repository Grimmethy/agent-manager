'use strict';

// One pass that gives a waiting chain step its missing `dependsOn`. A step `N of M of a chain` (N > 1) with no dependsOn is linked to the
// sibling step N-1 that shares its chain (the same promptContext.decomposedFrom parent id). Runs once per call: no timers, no polling.
// The store is injected: store.listWaiting() returns the waiting records, store.update(id, patch) patches one record in place (queue-owner.update
// semantics: patch is shallow-merged over the stored record). A record is changed only when exactly one sibling matches (P-8).

const STEP_RE = /Step (\d+) of (\d+) of a chain/;

function stepOf(record) {
  const text = record && record.promptContext && typeof record.promptContext.rawText === 'string' ? record.promptContext.rawText : '';
  const m = STEP_RE.exec(text);
  if (!m) return null;
  return { step: Number(m[1]), total: Number(m[2]) };
}

function chainOf(record) {
  const p = record && record.promptContext;
  if (p && typeof p.decomposedFrom === 'string' && p.decomposedFrom) return p.decomposedFrom;
  return record && record.id ? record.id : null;
}

// Exactly one waiting record of the same chain at step N-1 with the same total; zero or several matches count as not found.
function findSibling(record, waiting) {
  const mine = stepOf(record);
  const chain = chainOf(record);
  if (!mine || !chain) return null;
  const matches = waiting.filter((other) => {
    if (other.id === record.id || chainOf(other) !== chain) return false;
    const s = stepOf(other);
    return s && s.step === mine.step - 1 && s.total === mine.total;
  });
  return matches.length === 1 ? matches[0] : null;
}

function sweepChainLinks(store, logPipelineEvent) {
  const changes = [];
  const waiting = store.listWaiting() || [];
  for (const record of waiting) {
    if (!record || typeof record !== 'object') continue;
    if (Array.isArray(record.dependsOn) && record.dependsOn.length) continue;
    const mine = stepOf(record);
    if (!mine || mine.step <= 1) continue;
    const sibling = findSibling(record, waiting);
    if (!sibling) {
      logPipelineEvent('chain-link-not-found', { id: record.id, step: mine.step, total: mine.total, chain: chainOf(record) });
      continue;
    }
    const entry = {
      stage: 'chain-link',
      at: new Date().toISOString(),
      detail: `dependsOn set to ${sibling.id} (was none)`,
    };
    try {
      const result = store.update(record.id, {
        dependsOn: [sibling.id],
        history: [...(Array.isArray(record.history) ? record.history : []), entry],
      });
      if (!result || result.updated === false) {
        logPipelineEvent('chain-link-skipped', { id: record.id, reason: result ? result.reason : 'no-result' });
        continue;
      }
      changes.push({ id: record.id, dependsOn: [sibling.id], sibling: sibling.id });
    } catch (err) {
      logPipelineEvent('chain-link-error', { id: record.id, error: String((err && err.message) || err) });
    }
  }
  return changes;
}

module.exports = { sweepChainLinks };
