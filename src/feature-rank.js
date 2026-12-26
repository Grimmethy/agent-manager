'use strict';

// feature-rank.js -- a shared rank map for the Feature Forge sortable feature list.
//
// One JSON file in the shared instances dir holds the current slug->rank map:
//   {ranks: {<slug>: <integer>}, receivedAt: <ISO>, count: <n>}
//
// The only event that rewrites it is the Feature Forge push (POST /api/feature-rank).
// No timer, no poll. Lanes read it live at claim time (next-claimable-task.js).
//
// Contract:
//   writeRankMap(map, now) -- validate, then atomically replace the whole file.
//                              Throws on invalid payload; old file untouched on error.
//   readRankMap()            -- mtime-cached read. Never throws. Returns {ok, ...}.
//   rankForSlug(slug)        -- integer rank or null.
//   syncStatus()             -- {synced, reason, receivedAt, count}.
//
// Audit trail: when the read state changes (ok <-> missing/unreadable/empty) we
// append ONE JSON line to feature-rank-audit.log. Identical consecutive states
// are skipped -- a busy tick re-evaluating the same queue must not grow the log.

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('./atomic-write.js');
const { sharedInstancesDir } = require('./instances-dir.js');
const { hubIdForTask } = require('./hub-priority.js');

const FILE_NAME = 'feature-rank.json';
const AUDIT_FILE = 'feature-rank-audit.log';
const MAX_ENTRIES = 5000;

// Module-level mtime cache so a tick that finds the file unchanged pays one stat
// and skips JSON.parse. Mirrors queue-cache.js's same-mtime fast path.
let cachedMtimeMs = 0;
let cachedData = null;

// Audit state: track last state to dedup consecutive identical writes.
// States are: 'ok' | 'missing' | 'unreadable' | 'empty'
let lastAuditState = null;

// Focus audit state: the last focus written to the audit log, keyed by the instances dir, repo and slug.
// Kept separate from lastAuditState so focus lines never affect the read-state dedup.
let lastFocusState = null;

function getInstancesDir(pipelineDir) {
  return sharedInstancesDir(pipelineDir || process.cwd());
}

function getRankMapPath(pipelineDir) {
  return path.join(getInstancesDir(pipelineDir), FILE_NAME);
}

function getAuditLogPath(pipelineDir) {
  return path.join(getInstancesDir(pipelineDir), AUDIT_FILE);
}

// ---- Validation ----

function validateMap(map) {
  if (map === null || typeof map !== 'object' || Array.isArray(map)) {
    throw new Error('feature-rank: map must be a plain object');
  }
  const keys = Object.keys(map);
  if (keys.length === 0) {
    throw new Error('feature-rank: map must not be empty');
  }
  if (keys.length > MAX_ENTRIES) {
    throw new Error(`feature-rank: map exceeds ${MAX_ENTRIES} entries (got ${keys.length})`);
  }
  for (const key of keys) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new Error(`feature-rank: slug must be a non-empty string (got ${JSON.stringify(key)})`);
    }
    const val = map[key];
    if (typeof val === 'number') {
      if (!Number.isInteger(val)) {
        throw new Error(`feature-rank: rank for "${key}" must be an integer (got ${JSON.stringify(val)})`);
      }
      continue;
    }
    if (val === null || typeof val !== 'object' || Array.isArray(val)) {
      throw new Error(`feature-rank: rank for "${key}" must be an integer or {rank, repo?, done?} (got ${JSON.stringify(val)})`);
    }
    if (typeof val.rank !== 'number' || !Number.isInteger(val.rank)) {
      throw new Error(`feature-rank: rank for "${key}" must be an integer (got ${JSON.stringify(val.rank)})`);
    }
    if (val.repo !== undefined && (typeof val.repo !== 'string' || val.repo.length === 0)) {
      throw new Error(`feature-rank: repo for "${key}" must be a non-empty string (got ${JSON.stringify(val.repo)})`);
    }
    if (val.done !== undefined && typeof val.done !== 'boolean') {
      throw new Error(`feature-rank: done for "${key}" must be a boolean (got ${JSON.stringify(val.done)})`);
    }
  }
}

function validateNow(now) {
  let d;
  if (now instanceof Date) {
    d = now;
  } else if (typeof now === 'string') {
    d = new Date(now);
  } else {
    throw new Error('feature-rank: now must be a Date or ISO string');
  }
  if (isNaN(d.getTime())) {
    throw new Error('feature-rank: now is not a valid date');
  }
  return d;
}

// ---- Audit writer (deduped) ----

function emitAudit(pipelineDir, state, reason) {
  if (state === lastAuditState) return; // dedup: identical consecutive state
  lastAuditState = state;
  try {
    const auditPath = getAuditLogPath(pipelineDir);
    const dir = path.dirname(auditPath);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(auditPath, JSON.stringify({ ts: new Date().toISOString(), state, reason }) + '\n');
  } catch {
    // best-effort audit trail -- must never break the real call
  }
}

// ---- Public API ----

/**
 * Validate and atomically write the rank map.
 * @param {Object<string, number>} map - slug -> integer rank
 * @param {Date|string} now - timestamp to stamp the file with
 * @returns {Object} {ok: true, path, receivedAt, count}
 * @throws {Error} on invalid payload; old file untouched
 */
function writeRankMap(map, now, pipelineDir) {
  validateMap(map);
  const date = validateNow(now);
  const file = getRankMapPath(pipelineDir);
  const ranks = {};
  const meta = {};
  for (const slug of Object.keys(map)) {
    const val = map[slug];
    if (typeof val === 'number') {
      ranks[slug] = val;
    } else {
      ranks[slug] = val.rank;
      const m = {};
      if (val.repo !== undefined) m.repo = val.repo;
      if (val.done !== undefined) m.done = val.done;
      meta[slug] = m;
    }
  }
  const payload = {
    ranks,
    meta,
    receivedAt: date.toISOString(),
    count: Object.keys(map).length,
  };
  // The instances folder may not exist yet (a fresh pipeline dir; the first push on 2026-11-18 failed with ENOENT on the temp file).
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomicSync(file, payload);
  // Invalidate cache on successful write
  cachedMtimeMs = 0;
  cachedData = null;
  emitAudit(pipelineDir, 'ok', 'written');
  return { ok: true, path: file, receivedAt: payload.receivedAt, count: payload.count };
}

/**
 * Read the rank map. Never throws.
 * @returns {Object} {ok: boolean, ranks?: Object, receivedAt?: string, count?: number, reason?: string}
 */
function readRankMap(pipelineDir) {
  const file = getRankMapPath(pipelineDir);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    emitAudit(pipelineDir, 'missing', 'no file');
    return { ok: false, reason: 'missing' };
  }
  const mtimeMs = stat.mtimeMs;
  // Mtime cache: skip parse if file unchanged
  if (mtimeMs === cachedMtimeMs && cachedData !== null) {
    return {
      ok: true,
      ranks: cachedData.ranks,
      meta: cachedData.meta,
      receivedAt: cachedData.receivedAt,
      count: cachedData.count,
      reason: 'cached',
    };
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    emitAudit(pipelineDir, 'unreadable', 'read failed');
    return { ok: false, reason: 'unreadable' };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    emitAudit(pipelineDir, 'unreadable', 'invalid JSON');
    return { ok: false, reason: 'unreadable' };
  }
  if (!data || typeof data !== 'object' || !data.ranks || typeof data.ranks !== 'object' || Array.isArray(data.ranks)) {
    emitAudit(pipelineDir, 'empty', 'missing ranks');
    return { ok: false, reason: 'empty' };
  }
  if (typeof data.receivedAt !== 'string' || typeof data.count !== 'number') {
    emitAudit(pipelineDir, 'empty', 'malformed metadata');
    return { ok: false, reason: 'empty' };
  }
  const meta = (data.meta && typeof data.meta === 'object' && !Array.isArray(data.meta)) ? data.meta : {};
  // Update cache
  cachedMtimeMs = mtimeMs;
  cachedData = { ranks: data.ranks, meta, receivedAt: data.receivedAt, count: data.count };
  emitAudit(pipelineDir, 'ok', 'read');
  return {
    ok: true,
    ranks: data.ranks,
    meta,
    receivedAt: data.receivedAt,
    count: data.count,
    reason: 'read',
  };
}

/**
 * Look up a single slug in the rank map.
 * @param {string} slug
 * @param {string} [pipelineDir]
 * @returns {number|null}
 */
function rankForSlug(slug, pipelineDir) {
  if (!slug || typeof slug !== 'string') return null;
  const state = readRankMap(pipelineDir);
  if (!state.ok || !state.ranks || !(slug in state.ranks)) return null;
  const v = state.ranks[slug];
  return (typeof v === 'number' && Number.isInteger(v)) ? v : null;
}

/**
 * Current sync status of the rank map.
 * @param {string} [pipelineDir]
 * @returns {Object} {synced: boolean, reason?: string, receivedAt?: string, count?: number}
 */
function syncStatus(pipelineDir) {
  const state = readRankMap(pipelineDir);
  return {
    synced: state.ok,
    reason: state.reason,
    meta: state.meta,
    receivedAt: state.receivedAt,
    count: state.count,
  };
}

// ---- Command line (used by the dashboard route python/dashboard/routes/feature_rank.py, so the rules live in this file only) ----
//   node src/feature-rank.js write    the whole map {slug: rank} as JSON on stdin -> {ok:true, count, receivedAt}; exit 1 and {ok:false, error} for a map that is refused
//   node src/feature-rank.js status   -> {ranks, receivedAt, count, synced, reason}; always exit 0
// The pipeline dir is AGENT_MANAGER_PIPELINE_DIR (else the working directory); AGENT_MANAGER_INSTANCES_DIR pins the folder as everywhere else.
function cli(argv, { stdin = () => fs.readFileSync(0, 'utf8'), out = (s) => process.stdout.write(s), env = process.env, now = () => new Date() } = {}) {
  const pipelineDir = String(env.AGENT_MANAGER_PIPELINE_DIR || '').trim() || undefined;
  const print = (o) => out(`${JSON.stringify(o)}\n`);
  if (argv[0] === 'status') {
    const s = readRankMap(pipelineDir);
    print({ ranks: s.ok ? s.ranks : {}, meta: s.ok ? s.meta : {}, receivedAt: s.ok ? s.receivedAt : null, count: s.ok ? s.count : 0, synced: s.ok === true, reason: s.ok ? null : s.reason });
    return 0;
  }
  if (argv[0] === 'write') {
    let map;
    try { map = JSON.parse(stdin()); } catch { print({ ok: false, error: 'feature-rank: the body is not JSON' }); return 1; }
    try {
      const done = writeRankMap(map, now(), pipelineDir);
      print({ ok: true, count: done.count, receivedAt: done.receivedAt });
      return 0;
    } catch (e) { print({ ok: false, error: String((e && e.message) || e) }); return 1; }
  }
  out('Usage: node src/feature-rank.js write|status\n');
  return 2;
}

if (require.main === module) process.exitCode = cli(process.argv.slice(2));

// ---- The claim order's band rule, in ONE place (FF-1/1d). Both claim paths use it: pickClaimableTasks (src/next-claimable-task.js) and
// nextAdhocLikeTask (src/task-sources.js), so they cannot drift apart.
//   band 0 = premium (rotation-demoted premium included), band 1 = ranked (an integer rank), band 2 = unranked.
// compareFeatureBand(a, b) takes {premium: boolean, rank: integer|null} and returns a sort number: bands in order, then lower rank first inside
// band 1; 0 means "same band and same rank": the caller falls through to its own existing order. With no usable rank map every rank is null,
// so every row is band 0 or 2 and the result is the caller's order of before.
function featureBand(premium, rank) {
  if (premium) return 0;
  return typeof rank === 'number' && Number.isInteger(rank) ? 1 : 2;
}
function compareFeatureBand(a, b) {
  const bandA = featureBand(a.premium, a.rank);
  const bandB = featureBand(b.premium, b.rank);
  if (bandA !== bandB) return bandA - bandB;
  if (bandA === 1 && a.rank !== b.rank) return a.rank - b.rank;
  return 0;
}
// The feature a task belongs to (FF-1/1e, claim time): its own featureSlug, else the featureSlug of the hub that owns it
// (queue/coordinating/<hub id>.json, the hub id from hubIdForTask: parentHub, else promptContext.decomposedFrom), else null. So a piece of a
// decomposed task is ranked with its feature without anything being copied onto it, and a rank change needs no propagation. `cache` (a Map,
// hub id -> slug or null) makes a claim tick read each hub record once; a hub record that is missing or unreadable gives null.
function resolveFeatureSlug(pipelineDir, task, cache) {
  if (!task || typeof task !== 'object') return null;
  if (typeof task.featureSlug === 'string' && task.featureSlug.trim()) return task.featureSlug.trim();
  const hubId = hubIdForTask(task);
  if (!hubId || !pipelineDir) return null;
  if (cache && cache.has(hubId)) return cache.get(hubId);
  let slug = null;
  try {
    const hub = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'coordinating', `${hubId}.json`), 'utf8'));
    if (hub && typeof hub.featureSlug === 'string' && hub.featureSlug.trim()) slug = hub.featureSlug.trim();
  } catch { slug = null; }
  if (cache) cache.set(hubId, slug);
  return slug;
}

// The rank of a task record, looked up live: null when neither it nor its hub has a featureSlug, or the map does not list the slug.
// `pipelineDir` is where the rank map lives (as for rankForSlug). `hub` = { pipelineDir, cache } is the queue the task sits in: with it a hub
// piece takes its hub's slug (resolveFeatureSlug); without it only the task's own featureSlug is read, as before.
function rankForTask(task, pipelineDir, hub) {
  const slug = hub && hub.pipelineDir ? resolveFeatureSlug(hub.pipelineDir, task, hub.cache) : (task && task.featureSlug);
  return typeof slug === 'string' && slug ? rankForSlug(slug, pipelineDir) : null;
}

// ---- Focus: the repo the pipeline should be working on (lowest-rank slug that is not Done) ----
// Writes one audit line {ts, focusRepo, slug, reason} only when the focus differs from lastFocusState.
// A null focus is recorded too (slug and focusRepo null, reason 'none-eligible'), so a transition to
// "nothing eligible" logs once and repeated nulls log nothing.
function emitFocusAudit(pipelineDir, repo, slug, reason) {
  const instancesDir = getInstancesDir(pipelineDir);
  if (
    lastFocusState &&
    lastFocusState.dir === instancesDir &&
    lastFocusState.repo === repo &&
    lastFocusState.slug === slug
  ) return;
  try {
    const auditPath = getAuditLogPath(pipelineDir);
    fs.mkdirSync(path.dirname(auditPath), { recursive: true });
    fs.appendFileSync(auditPath, JSON.stringify({ ts: new Date().toISOString(), focusRepo: repo, slug, reason }) + '\n');
    lastFocusState = { dir: instancesDir, repo, slug };
  } catch {
    // best-effort audit trail -- must never break the real call
  }
}

/**
 * The repo of the lowest-rank slug whose meta.done !== true. Entries without a repo are skipped.
 * Ties on rank are broken by slug sort order so the answer is deterministic.
 * @param {string} [pipelineDir]
 * @returns {string|null} the repo, or null when the map is not ok, has no meta, is empty, or has no eligible repo. Never throws.
 */
function focusRepo(pipelineDir) {
  try {
    const state = readRankMap(pipelineDir);
    if (!state || !state.ok || !state.meta || typeof state.meta !== 'object' || !state.ranks) {
      emitFocusAudit(pipelineDir, null, null, 'none-eligible');
      return null;
    }
    let best = null;
    for (const slug of Object.keys(state.ranks).sort()) {
      const m = state.meta[slug];
      if (!m || typeof m.repo !== 'string' || m.repo.length === 0) continue;
      if (m.done === true) continue;
      const rank = state.ranks[slug];
      if (typeof rank !== 'number') continue;
      if (best === null || rank < best.rank) best = { slug, rank, repo: m.repo };
    }
    if (best === null) {
      emitFocusAudit(pipelineDir, null, null, 'none-eligible');
      return null;
    }
    emitFocusAudit(pipelineDir, best.repo, best.slug, 'top-ranked');
    return best.repo;
  } catch {
    return null;
  }
}

module.exports = {
  focusRepo,
  featureBand,
  compareFeatureBand,
  rankForTask,
  resolveFeatureSlug,
  cli,
  writeRankMap,
  readRankMap,
  rankForSlug,
  syncStatus,
  // Exposed for testing / introspection
  _resetCache() { cachedMtimeMs = 0; cachedData = null; },
  _resetAudit() { lastAuditState = null; },
  _getRankMapPath: getRankMapPath,
  _getAuditLogPath: getAuditLogPath,
};
