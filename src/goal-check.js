'use strict';

// Goal check (FF-55): when a feature moves to complete, one goal-check item goes into the CEO's work list (never the dev manager's).
// The item holds the feature's name, the owner's request text, its merged pieces and the settings those pieces read with their values.
// The CEO runs it with the goal-checker skill and records one result: works | partly works | not connected | switched off | could not check.
// A merge, a passed test or a ticked list is never proof of works. Each miss files one repair on the same feature.
// Event-driven only: nothing here waits, polls or schedules.

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('./atomic-write.js');

const SKILL = 'goal-checker';
const OWNER_ROLE = 'ceo';
const VERDICTS = ['works', 'partly works', 'not connected', 'switched off', 'could not check'];
const MISSES = ['partly works', 'not connected', 'switched off'];
const WEAK_PROOF = ['merge', 'test', 'checklist'];

function storePath(pipelineDir) {
  if (!pipelineDir) throw new Error('goal-check: a pipeline folder is required');
  return path.join(pipelineDir, 'instances', 'ceo-goal-checks.json');
}

function readStore(pipelineDir) {
  try {
    const s = JSON.parse(fs.readFileSync(storePath(pipelineDir), 'utf8'));
    return { items: s.items || [], results: s.results || [], repairs: s.repairs || [] };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { items: [], results: [], repairs: [] };
    throw e;
  }
}

function writeStore(pipelineDir, store) {
  writeJsonAtomicSync(storePath(pipelineDir), store);
}

// Same feature + same set of merged pieces = same completion.
function completionKey(featureId, mergedPieceIds) {
  return `${featureId}:${[...new Set(mergedPieceIds || [])].sort().join(',')}`;
}

// Reads the check's content from the done task records of one feature.
function goalCheckSources({ pipelineDir, featureId }) {
  const dir = path.join(pipelineDir, 'queue', 'done');
  const pieces = [];
  for (const name of fs.readdirSync(dir)) {
    let r;
    try { r = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (r && typeof r === 'object' && r.featureSlug === featureId && r.mergedAt) pieces.push(r);
  }
  pieces.sort((a, b) => String(a.mergedAt).localeCompare(String(b.mergedAt)));
  const first = pieces[0] || {};
  const settings = [];
  for (const p of pieces) {
    for (const s of Array.isArray(p.settings) ? p.settings : []) {
      if (s && s.name) settings.push({ name: s.name, value: s.value, pieceId: p.id });
    }
  }
  return {
    featureName: first.featureName || featureId,
    requestText: (first.promptContext && first.promptContext.rawText) || first.requestText || '',
    mergedPieceIds: pieces.map((p) => p.id),
    settings,
  };
}

// -> { queued: true, item } | { queued: false, duplicate: true }. Throws when the item cannot be stored.
function enqueueGoalCheck({ pipelineDir, featureId, featureName, requestText, mergedPieceIds, settings }) {
  const key = completionKey(featureId, mergedPieceIds);
  const store = readStore(pipelineDir);
  if (store.items.some((i) => i.completionKey === key)) return { queued: false, duplicate: true };
  const item = {
    id: `goal-check-${featureId}-${store.items.length + 1}`,
    holder: OWNER_ROLE,
    skill: SKILL,
    featureId,
    featureName: featureName || featureId,
    requestText: requestText || '',
    mergedPieceIds: [...(mergedPieceIds || [])],
    settings: [...(settings || [])],
    completionKey: key,
    queuedAt: new Date().toISOString(),
  };
  store.items.push(item);
  writeStore(pipelineDir, store);
  return { queued: true, item };
}

// The completion-event entry: reads the sources and queues. Never throws; a failure is returned so the caller logs it.
function onFeatureCompletedGoalCheck(featureId, { pipelineDir, sources } = {}) {
  try {
    const s = sources || goalCheckSources({ pipelineDir, featureId });
    return enqueueGoalCheck({ pipelineDir, featureId, ...s });
  } catch (error) {
    return { queued: false, error: String((error && error.message) || error).slice(0, 300) };
  }
}

// result: { itemId, verdict, unmetSentence?, proof: { kind, text } }
function recordResult({ pipelineDir, result }) {
  const store = readStore(pipelineDir);
  const item = store.items.find((i) => i.id === result.itemId);
  if (!item) throw new Error(`goal-check: no item ${result.itemId}`);
  if (!VERDICTS.includes(result.verdict)) throw new Error(`goal-check: unknown verdict ${result.verdict}`);
  const proof = result.proof || {};
  let verdict = result.verdict;
  let unmet = result.unmetSentence || '';
  if (verdict === 'works' && (!proof.text || WEAK_PROOF.includes(proof.kind))) {
    verdict = 'could not check';
    unmet = unmet || 'a merge, a passed test or a ticked list is not proof of works';
  }
  const stored = { itemId: item.id, featureId: item.featureId, verdict, unmetSentence: unmet, proof: { kind: proof.kind || '', text: proof.text || '' }, at: new Date().toISOString() };
  if (MISSES.includes(verdict) && !stored.unmetSentence) throw new Error('goal-check: a miss needs the unmet sentence of the request');
  store.results = store.results.filter((r) => r.itemId !== item.id);
  store.results.push(stored);
  let repair = null;
  if (MISSES.includes(verdict) && !store.repairs.some((r) => r.itemId === item.id)) {
    repair = { itemId: item.id, featureId: item.featureId, verdict, unmetSentence: stored.unmetSentence, proof: stored.proof, at: stored.at };
    store.repairs.push(repair);
  }
  writeStore(pipelineDir, store);
  return { result: stored, repair };
}

// What the CEO sees at its next look: items with no result are waiting; completed features with no item are not checked.
function ceoGoalCheckView({ pipelineDir, completedFeatureIds = [] }) {
  const store = readStore(pipelineDir);
  const done = new Set(store.results.map((r) => r.itemId));
  const queued = new Set(store.items.map((i) => i.featureId));
  return {
    waiting: store.items.filter((i) => !done.has(i.id)),
    notChecked: completedFeatureIds.filter((f) => !queued.has(f)),
    results: store.results,
  };
}

// One line per feature for the CEO card, short enough for one 375 px column.
function ceoLine(featureId, view) {
  if (view.notChecked.includes(featureId)) return `${featureId}: not checked`;
  if (view.waiting.some((i) => i.featureId === featureId)) return `${featureId}: waiting`;
  const r = view.results.filter((x) => x.featureId === featureId).pop();
  return r ? `${featureId}: ${r.verdict}` : `${featureId}: no check`;
}

module.exports = { SKILL, VERDICTS, completionKey, goalCheckSources, enqueueGoalCheck, onFeatureCompletedGoalCheck, recordResult, ceoGoalCheckView, ceoLine, readStore };
