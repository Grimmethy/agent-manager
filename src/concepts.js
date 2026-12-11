'use strict';

// Concept registry (2026-09-06, Grimmethy: "break the existing project down into
// concepts that can each be given this same kind of research treatment... give us a log
// of the work done on these concepts... track how much of the concept we built from
// scratch compared to using resources found in other repos").
//
// A "concept" is a named, narrow topic (e.g. "chat-context-trimming",
// "web-search-capability") that gets the same treatment already run twice by hand this
// session: a research fork surveys other projects, deep-dives them, and files findings
// via writeSideFindingInbox()/side-finding-sweep.js. This module is just the registry
// row + tally counters for that pattern -- the actual audit trail (which brain-dump
// entries and tasks belong to a concept) is a query over existing data
// (getConceptTimeline), not a duplicated log, so it can never drift from the source.
//
// v1 scope is deliberately narrow: concepts are created manually or organically (the
// first research fork on a new topic creates its row), never by an autonomous
// pipeline-driven task source -- see the plan's "explicitly out of scope" section for
// why (mirrors the arch_import premise-check incident's risk shape).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { conceptsPath, createJsonStore } = require('./concepts-store.js');
const { CONCEPT_BUILD_INSTRUCTION, injectConceptBuildInstruction, extractConceptBuildReport } = require('./concept-build-marker.js');
const { STABLE_CONCEPT_STATUSES, isStableConceptStatus, nextStatusAfterResearch, nextStatusAfterBuildTally } = require('./concept-state.js');

// Persistence lives in concepts-store.js (AC-208, rebased 2026-12-10); `store` (optional) is any { load(), save(data) }, the JSON file by default.
function resolveStore(pipelineDir, store) {
  return store || createJsonStore(pipelineDir);
}

// The loaded registry, normalised: always an object with a concepts array (a store that returns anything else reads as empty).
function loadConcepts(pipelineDir, store) {
  let data = resolveStore(pipelineDir, store).load();
  if (data === null || typeof data !== 'object') data = { concepts: [] };
  if (!Array.isArray(data.concepts)) data.concepts = [];
  return data;
}

function writeConcepts(pipelineDir, data, store) {
  resolveStore(pipelineDir, store).save(data);
}

function findConcept(data, id) {
  return data.concepts.find((c) => c && c.id === id) || null;
}

function slugify(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'concept';
}

// Idempotent on the slugified name -- a second research fork "creating" a concept that
// already exists (organic-creation path, no coordination between callers) must return
// the existing row unchanged, never a duplicate.
// 2026-09-08, Grimmethy: "establish a single, documented task log template ... a blank
// template that can be viewed in the concepts tab" -- every existing concept is a
// narrative research finding (a flat prose `description`, rendered as plain escaped
// text, no markdown). `kind` distinguishes a REFERENCE document (a schema/template, not
// a finding) so the dashboard can render it with real headers/lists instead -- see
// index.html's renderConceptCard. Omitted (undefined) for every existing caller and
// every concept created before this, which is the point: a concept with no `kind` keeps
// today's exact rendering, unaffected.
function createConceptUnlocked({ name, description, kind }, pipelineDir, { createdBy, store } = {}) {
  const data = loadConcepts(pipelineDir, store);
  const slug = slugify(name);
  const existing = data.concepts.find((c) => c && c.slug === slug);
  if (existing) return existing;

  const concept = {
    id: `concept-${slug}-${crypto.randomBytes(3).toString('hex')}`,
    slug,
    name: String(name || '').trim(),
    description: String(description || '').trim(),
    status: 'open',
    createdAt: new Date().toISOString(),
    createdBy: createdBy === 'organic' ? 'organic' : 'manual',
    researchForkCount: 0,
    lastResearchedAt: null,
    builtFromScratchCount: 0,
    adaptedFromResourceCount: 0,
  };
  if (kind === 'reference') concept.kind = 'reference';
  data.concepts.push(concept);
  writeConcepts(pipelineDir, data, store);
  return concept;
}

// A concept parked (shelved) or finished (shipped) is a deliberate, terminal-for-now
// decision -- mirrors task-disposition.js's own STABLE_TERMINAL_STAGES convention (a
// stable state a sweep/mutation must never silently reopen). Every mutator below that
// would otherwise keep nudging status forward (research, build-tally) now refuses to
// touch a concept in one of these states until it's explicitly reopened -- e.g. a stray
// research fork landing after Task Atomization was shelved for "a day of work, backlog
// takes priority" must not silently flip it back to 'researched' and erase that decision.
// The status rules (the stable set and the forward transitions) live in concept-state.js (AC-173, rebased 2026-12-10).

// { data, concept } when the concept exists and is not in a stable state (shelved, shipped); otherwise null.
function loadMutableConcept(pipelineDir, conceptId, store) {
  const data = loadConcepts(pipelineDir, store);
  const concept = findConcept(data, conceptId);
  if (!concept || isStableConceptStatus(concept.status)) return null;
  return { data, concept };
}

function recordConceptResearchUnlocked(pipelineDir, conceptId, { store } = {}) {
  if (!conceptId) return null;
  const guarded = loadMutableConcept(pipelineDir, conceptId, store);
  if (!guarded) return null;
  const { data, concept } = guarded;
  concept.researchForkCount = (concept.researchForkCount || 0) + 1;
  concept.lastResearchedAt = new Date().toISOString();
  concept.status = nextStatusAfterResearch(concept);
  writeConcepts(pipelineDir, data, store);
  return concept;
}

// kind: 'scratch' | 'adapted'. Self-reported by the implementing model -- deliberately
// unverified in v1 (see plan's "explicitly out of scope"); the dashboard must label this
// tally as such rather than presenting it as fact.
function recordConceptBuildTallyUnlocked(pipelineDir, conceptId, kind, { store } = {}) {
  if (!conceptId || (kind !== 'scratch' && kind !== 'adapted')) return null;
  const guarded = loadMutableConcept(pipelineDir, conceptId, store);
  if (!guarded) return null;
  const { data, concept } = guarded;
  if (kind === 'scratch') concept.builtFromScratchCount = (concept.builtFromScratchCount || 0) + 1;
  else concept.adaptedFromResourceCount = (concept.adaptedFromResourceCount || 0) + 1;
  concept.status = nextStatusAfterBuildTally(concept);
  writeConcepts(pipelineDir, data, store);
  return concept;
}

// Lifecycle (2026-09-06, Grimmethy: "I envision them as a sort of hub we can return to
// and develop and optimize over time" -- real registry data confirmed the actual gap:
// 14 of 16 tracked concepts were stuck at 'researched' forever, indistinguishable
// between "genuinely forgotten" and "deliberately parked" -- e.g. Task Atomization,
// explicitly scoped as "a job for a whole day of work" and shelved with the backlog
// taking priority, had no way to record that decision at all).
//
// shelveConcept: parks a concept deliberately, with WHY and (optionally) what would make
// it worth reopening -- the two things a future session actually needs to pick this back
// up without re-deriving the same judgment call from scratch. statusBeforeShelve is
// stashed so reopenConcept can restore real progress state (researched vs in-progress)
// instead of resetting every reopened concept back to a blank slate.
function shelveConceptUnlocked(pipelineDir, conceptId, { reason, revisitCondition, store } = {}) {
  if (!conceptId || !reason) return null;
  const guarded = loadMutableConcept(pipelineDir, conceptId, store);
  if (!guarded) return null;
  const { data, concept } = guarded;
  concept.statusBeforeShelve = concept.status;
  concept.status = 'shelved';
  concept.shelvedAt = new Date().toISOString();
  concept.shelvedReason = String(reason).trim();
  concept.revisitCondition = revisitCondition ? String(revisitCondition).trim() : null;
  writeConcepts(pipelineDir, data, store);
  return concept;
}

// reopenConcept: the only way out of 'shelved' (or 'shipped', for the rare "actually,
// more to do here" case) -- restores whatever status the concept held right before it
// was shelved, defaulting to 'researched' for a shipped concept reopened with no prior
// shelve on record. Clears the shelve-specific fields rather than leaving stale ones
// that would misleadingly suggest the concept is still parked.
function reopenConceptUnlocked(pipelineDir, conceptId, { store } = {}) {
  if (!conceptId) return null;
  const data = loadConcepts(pipelineDir, store);
  const concept = findConcept(data, conceptId);
  if (!concept || !isStableConceptStatus(concept.status)) return null;
  concept.status = concept.statusBeforeShelve || 'researched';
  delete concept.statusBeforeShelve;
  delete concept.shelvedAt;
  delete concept.shelvedReason;
  delete concept.revisitCondition;
  writeConcepts(pipelineDir, data, store);
  return concept;
}

// shipConcept: the concept's work is genuinely done, not just "some work happened"
// (which 'in-progress' already means) -- a real terminal state a hub view can use to
// stop surfacing a concept as active work.
function shipConceptUnlocked(pipelineDir, conceptId, { store } = {}) {
  if (!conceptId) return null;
  const guarded = loadMutableConcept(pipelineDir, conceptId, store);
  if (!guarded) return null;
  const { data, concept } = guarded;
  concept.status = 'shipped';
  concept.shippedAt = new Date().toISOString();
  writeConcepts(pipelineDir, data, store);
  return concept;
}

// Computed on demand from existing data, never persisted -- a concept's audit trail is
// a query over brain-dump.json (findings raised while researching/working on it) and
// task history (implementation work tagged with this concept), so it can't drift from
// the source of truth the way a duplicated log could.
function getConceptTimeline(pipelineDir, conceptId, { loadBrainDump, listTaskHistory } = {}) {
  const rows = [];

  if (typeof loadBrainDump === 'function') {
    let brainDump;
    try {
      brainDump = loadBrainDump(path.join(pipelineDir, 'brain-dump.json'));
    } catch { brainDump = { entries: [] }; }
    for (const entry of (brainDump.entries || [])) {
      if (entry && entry.raisedBy && entry.raisedBy.conceptId === conceptId) {
        rows.push({
          at: entry.capturedAt || entry.lastSeenAt || null,
          kind: 'research-finding',
          ref: entry.id,
          summary: (entry.rawText || '').split('\n')[0].slice(0, 120),
        });
      }
    }
  }

  if (typeof listTaskHistory === 'function') {
    let tasks;
    try {
      tasks = listTaskHistory(pipelineDir) || [];
    } catch { tasks = []; }
    for (const task of tasks) {
      if (task && task.conceptId === conceptId) {
        rows.push({
          at: task.completedAt || task.updatedAt || task.createdAt || null,
          kind: 'task',
          ref: task.id,
          summary: task.title || task.id,
        });
      }
    }
  }

  rows.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
  return rows;
}

const LOCK_MAX_ATTEMPTS = 100000;
const LOCK_DEADLINE_MS = 30000;
const LOCK_STALE_UNREADABLE_MS = 10000;
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  Atomics.wait(SLEEP_CELL, 0, 0, ms);
}

function removeLockFile(lockPath) {
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch (err) {
    return err.code === 'ENOENT';
  }
}

// Returns true when the stale lock was removed (or vanished), so the caller retries at once.
function tryRemoveStaleLock(lockPath) {
  let raw;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    return err.code === 'ENOENT';
  }
  const pid = parseInt(raw, 10);
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      if (err.code !== 'ESRCH') return false;
    }
    return removeLockFile(lockPath);
  }
  let ageMs;
  try {
    ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
  } catch (err) {
    return err.code === 'ENOENT';
  }
  if (ageMs < LOCK_STALE_UNREADABLE_MS) return false;
  return removeLockFile(lockPath);
}

// Cross-process mutual exclusion around a load -> modify -> write cycle. Forks are separate
// processes, so an in-process mutex cannot protect concepts.json. NOT reentrant: fn must never
// call another withConceptsLock-wrapped function.
function withConceptsLock(pipelineDir, fn) {
  fs.mkdirSync(pipelineDir, { recursive: true });
  const lockPath = path.join(pipelineDir, 'concepts.json.lock');
  const deadline = Date.now() + LOCK_DEADLINE_MS;
  let fd = null;
  let attempts = 0;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (attempts >= LOCK_MAX_ATTEMPTS || Date.now() >= deadline) {
        throw new Error(`[withConceptsLock] could not acquire ${lockPath} after ${attempts} attempts (${LOCK_DEADLINE_MS}ms budget)`);
      }
      attempts += 1;
      if (!tryRemoveStaleLock(lockPath)) sleepMs(1 + Math.floor(Math.random() * 10));
    }
  }
  try {
    fs.writeSync(fd, String(process.pid));
  } catch (err) {
    // pid is diagnostic only; the lock file's existence is what matters
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch (err) { /* already closed */ }
    removeLockFile(lockPath);
  }
}

// The file lock guards concepts.json; an injected store (opts.store) keeps its own consistency, so it runs without the lock (AC-208).
function locked(pipelineDir, opts, fn) {
  return opts && opts.store ? fn() : withConceptsLock(pipelineDir, fn);
}

function createConcept(spec, pipelineDir, opts) {
  return locked(pipelineDir, opts, () => createConceptUnlocked(spec, pipelineDir, opts));
}

function recordConceptResearch(pipelineDir, conceptId, opts = {}) {
  return locked(pipelineDir, opts, () => recordConceptResearchUnlocked(pipelineDir, conceptId, opts));
}

function recordConceptBuildTally(pipelineDir, conceptId, kind, opts = {}) {
  return locked(pipelineDir, opts, () => recordConceptBuildTallyUnlocked(pipelineDir, conceptId, kind, opts));
}

function shelveConcept(pipelineDir, conceptId, opts) {
  return locked(pipelineDir, opts, () => shelveConceptUnlocked(pipelineDir, conceptId, opts));
}

function reopenConcept(pipelineDir, conceptId, opts = {}) {
  return locked(pipelineDir, opts, () => reopenConceptUnlocked(pipelineDir, conceptId, opts));
}

function shipConcept(pipelineDir, conceptId, opts = {}) {
  return locked(pipelineDir, opts, () => shipConceptUnlocked(pipelineDir, conceptId, opts));
}

module.exports = {
  conceptsPath,
  createJsonStore,
  loadConcepts,
  writeConcepts,
  findConcept,
  createConcept,
  recordConceptResearch,
  recordConceptBuildTally,
  getConceptTimeline,
  CONCEPT_BUILD_INSTRUCTION,
  injectConceptBuildInstruction,
  extractConceptBuildReport,
  STABLE_CONCEPT_STATUSES,
  isStableConceptStatus,
  shelveConcept,
  reopenConcept,
  shipConcept,
};
