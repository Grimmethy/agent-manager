'use strict';

// grill-model.js -- the Grill model of each task's Feature Forge feature, and the pieces grouped by it (Feature Forge 'A Failures tab on the dashboard', FF-3).
// Owner 2026-12-01: "add the Grill model column". Read-only, no timer, no model call.
//
//   feature slug   a record's raisedFrom 'feature-forge:<slug>/...' (promptContext.raisedFrom, else the record's own raisedFrom); a hub piece with none uses its
//                  parentHub record's (followed up the chain). The slug counts only when features/<slug>/ exists in the Feature Forge folder; otherwise the task
//                  is NO_FEATURE (not a Feature Forge piece).
//   Grill model    the feature's session files features/<slug>/.grill/*.json, fields provider and model, as '<provider>/<model>'; a session with no model field
//                  (the claude provider does not record one) is '<provider>/unknown'. No session file = NONE. Sessions with more than one model: the model of
//                  the sessions whose id is named in the feature's interview.md (the transcript the Grill saved), else MIXED.
//   groupByGrillModel   per Grill model, over the Feature Forge pieces with any history entry in the window (a hub parent whose pieces are records is left out:
//                  its pieces are counted): pieces, clean first passes (merged, no failure ever), failed then passed (merged after a failure), carried by hand
//                  (a CARRIED BY HAND record names it), carried by Sonnet / Opus (a friction-ledger carry row for the task; it wins over the by-hand record),
//                  not yet built (none of those), and the cause of each piece's first failure.

const fs = require('fs');
const path = require('path');

const NONE = 'none';
const MIXED = 'mixed';
const NO_FEATURE = 'no feature';
const PREFIX = 'feature-forge:';

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const ms = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };

function ownSlug(rec) {
  const pc = rec && rec.promptContext && typeof rec.promptContext === 'object' ? rec.promptContext : {};
  const raised = typeof pc.raisedFrom === 'string' ? pc.raisedFrom : (typeof rec.raisedFrom === 'string' ? rec.raisedFrom : '');
  if (!raised.startsWith(PREFIX)) return null;
  const slug = raised.slice(PREFIX.length).split('/')[0].trim();
  return slug || null;
}

// The slug of a record, or of its hub parent chain. records: Map id -> record.
function featureSlugOf(rec, records) {
  const seen = new Set();
  let cur = rec;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    const slug = ownSlug(cur);
    if (slug) return slug;
    cur = cur.parentHub ? records.get(String(cur.parentHub)) : null;
  }
  return null;
}

const label = (s) => `${String(s.provider || 'unknown')}/${s.model ? String(s.model) : 'unknown'}`;

// The Grill model label of one feature folder (features/<slug>).
function grillModelOfFeature(featureDir) {
  let names = [];
  try { names = fs.readdirSync(path.join(featureDir, '.grill')).filter((n) => n.endsWith('.json')); } catch { return NONE; }
  const sessions = names.map((n) => readJson(path.join(featureDir, '.grill', n))).filter((s) => s && typeof s === 'object');
  if (!sessions.length) return NONE;
  const all = new Set(sessions.map(label));
  if (all.size === 1) return [...all][0];
  let interview = '';
  try { interview = fs.readFileSync(path.join(featureDir, 'interview.md'), 'utf8'); } catch { /* no transcript saved */ }
  const saved = new Set(sessions.filter((s) => s.id && interview.includes(String(s.id))).map(label));
  return saved.size === 1 ? [...saved][0] : MIXED;
}

// A function id -> Grill model label (NO_FEATURE for a task that is not a Feature Forge piece). One folder read per feature.
function grillModelLookup(records, featuresDir) {
  const perSlug = new Map();
  return (id) => {
    const rec = records.get(id);
    const slug = rec ? featureSlugOf(rec, records) : null;
    if (!slug || slug.includes('..')) return NO_FEATURE;
    if (!perSlug.has(slug)) {
      const dir = path.join(featuresDir, slug);
      perSlug.set(slug, fs.existsSync(dir) ? grillModelOfFeature(dir) : NO_FEATURE);
    }
    return perSlug.get(slug);
  };
}

// One piece's outcome bucket (a counter name of the groups) and its failure events: a friction-ledger carry row wins over a CARRIED BY HAND record, then merged
// with no failure ever = cleanFirstPass, merged after a failure = failedThenPassed, else notYetBuilt. Shared with src/lib/drafting-model.js (FF-5).
function pieceOutcome(rec, { failStages, isCarriedByHand, ledgerModel }) {
  const history = Array.isArray(rec.history) ? rec.history : [];
  const fails = history.filter((h) => h && failStages.has(h.stage) && ms(h.at) !== null);
  const merged = ms(rec.mergedAt) !== null || history.some((h) => h && h.stage === 'merged');
  const carrier = ledgerModel(rec.id);
  let bucket;
  if (carrier === 'opus') bucket = 'carriedByOpus';
  else if (carrier === 'sonnet') bucket = 'carriedBySonnet';
  else if (isCarriedByHand(rec.id)) bucket = 'carriedByHand';
  else if (merged && !fails.length) bucket = 'cleanFirstPass';
  else if (merged) bucket = 'failedThenPassed';
  else bucket = 'notYetBuilt';
  return { bucket, fails };
}

// records: Map id -> record; modelOf: grillModelLookup(...); isCarriedByHand(id); ledgerModel(id) -> 'sonnet' | 'opus' | null; classifyFirst(rec, event) -> cause.
function groupByGrillModel({ records, modelOf, since, nowMs, failStages, isCarriedByHand, ledgerModel, classifyFirst }) {
  const parents = new Set();
  for (const rec of records.values()) if (rec.parentHub) parents.add(String(rec.parentHub));
  const groups = new Map();
  for (const rec of records.values()) {
    if (parents.has(rec.id)) continue;
    const model = modelOf(rec.id);
    if (model === NO_FEATURE) continue;
    const history = Array.isArray(rec.history) ? rec.history : [];
    const active = history.some((h) => { const t = h && ms(h.at); return t !== null && t >= since && t <= nowMs; });
    if (!active) continue;
    if (!groups.has(model)) groups.set(model, { model, pieces: 0, cleanFirstPass: 0, failedThenPassed: 0, carriedByHand: 0, carriedBySonnet: 0, carriedByOpus: 0, notYetBuilt: 0, firstFailureCauses: {}, taskIds: [] });
    const g = groups.get(model);
    g.pieces += 1;
    g.taskIds.push(rec.id);
    const { bucket, fails } = pieceOutcome(rec, { failStages, isCarriedByHand, ledgerModel });
    g[bucket] += 1;
    if (fails.length) {
      const first = fails.reduce((a, b) => (ms(b.at) < ms(a.at) ? b : a));
      const cause = classifyFirst(rec, first);
      g.firstFailureCauses[cause] = (g.firstFailureCauses[cause] || 0) + 1;
    }
  }
  return [...groups.values()].map((g) => ({ ...g, taskIds: g.taskIds.sort() }))
    .sort((a, b) => b.pieces - a.pieces || a.model.localeCompare(b.model));
}

module.exports = { pieceOutcome, featureSlugOf, grillModelOfFeature, grillModelLookup, groupByGrillModel, NONE, MIXED, NO_FEATURE };
