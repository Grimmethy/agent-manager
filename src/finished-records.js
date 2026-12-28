'use strict';

// finished-records.js -- the facts of every finished record in every project, in ONE SQLite file (WAL mode).
//
// One table, keyed by (project, record path). Each row holds the cache key (path, size, mtimeMs, ctimeMs), the source file name,
// every fact that factsOf() in done-record-index.js and pipeline-ops record-index.js produce (see FACT_COLUMNS), and `replaces`.
//
// A record is parsed again only when it is new or its key changed. Changes are found by a listing of one project's folder, and the listing
// runs only when a caller asks (readFactsByProject). There are no timers, watchers or sleep loops.
//
// A damaged index (not a database, or failing quick_check) is deleted and rebuilt from the records; the index is only a copy, so this changes
// speed only. An index of another INDEX_VERSION is rebuilt silently, as done-record-index.js does. An open that cannot succeed throws
// FinishedRecordsOpenError (code FINISHED_RECORDS_OPEN, with the run id) for the caller to log.

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const INDEX_VERSION = 2;
const INDEX_FILE_NAME = 'finished-records.sqlite';
const BUSY_TIMEOUT_MS = 5000;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const FR_DAMAGED = 'FR_DAMAGED';
const MERGED_SHA_RE = /@\s*([0-9a-f]{6,40})\b/;
const str = (v) => (typeof v === 'string' ? v : null);

class FinishedRecordsOpenError extends Error {
  constructor(message, { runId = null, indexFile = null, cause = undefined } = {}) {
    super(message, { cause });
    this.name = 'FinishedRecordsOpenError';
    this.code = 'FINISHED_RECORDS_OPEN';
    this.runId = runId;
    this.indexFile = indexFile;
  }
}

// The agent/* branch of the latest `applied` event (first word of its detail), or null.
function appliedBranchOf(task) {
  const h = Array.isArray(task.history) ? task.history : [];
  for (let i = h.length - 1; i >= 0; i -= 1) {
    const ev = h[i];
    if (ev && ev.stage === 'applied' && ev.detail) {
      const first = String(ev.detail).split(/\s/)[0];
      if (first.startsWith('agent/')) return first;
    }
  }
  return null;
}

// The commit SHA named by the latest `merged` event's detail, or null.
function mergedShaOf(task) {
  const h = Array.isArray(task.history) ? task.history : [];
  for (let i = h.length - 1; i >= 0; i -= 1) {
    const ev = h[i];
    if (ev && ev.stage === 'merged' && typeof ev.detail === 'string') {
      const m = MERGED_SHA_RE.exec(ev.detail);
      if (m) return m[1];
    }
  }
  return null;
}

// The fact object for one parsed record (same fields as done-record-index.js factsOf). `file` is the file name with .json.
function factsOf(task, file) {
  const pc = task.promptContext && typeof task.promptContext === 'object' ? task.promptContext : {};
  const resp = String(task.implementResponse || '');
  const pv = pc.priorVerdict && typeof pc.priorVerdict === 'object' ? pc.priorVerdict : null;
  const ar = task.autoRetired && typeof task.autoRetired === 'object' ? task.autoRetired : null;
  const sup = task.supersededBy && typeof task.supersededBy === 'object' ? { state: str(task.supersededBy.state) } : null;
  const df = pc.derivedFrom && typeof pc.derivedFrom === 'object' ? { taskId: str(pc.derivedFrom.taskId), source: str(pc.derivedFrom.source) } : null;
  const attempt = Number(pv && pv.attempt);
  return {
    file,
    id: str(task.id), title: str(task.title), source: str(task.source), domain: str(task.domain), createdAt: str(task.createdAt),
    terminalDisposition: str(task.terminalDisposition), mergedAt: str(task.mergedAt),
    hubId: str(task.hubId), hubLabel: str(task.hubLabel) || str(pc.hubLabel), parentHub: str(task.parentHub),
    stackedBranch: str(task.stacked && task.stacked.branch),
    pinnedWorker: !!task.pinnedWorker, humanQueued: !!task.humanQueued, premiumPriority: !!task.premiumPriority,
    inertTargetReadmitted: !!task.inertTargetReadmitted,
    requeuedForFixes: Array.isArray(task.requeuedForFixes) ? task.requeuedForFixes.filter((x) => typeof x === 'string') : [],
    supersededBy: sup,
    appliedBranch: appliedBranchOf(task), mergedSha: mergedShaOf(task),
    rawTextHead: str(pc.rawText) ? pc.rawText.slice(0, 80) : null,
    brainDumpEntryId: str(pc.brainDumpEntryId), raisedFrom: str(task.raisedFrom) || str(pc.raisedFrom), redoOf: str(pc.redoOf),
    symbol: str(pc.symbol), definedIn: str(pc.definedIn),
    derivedFrom: df,
    priorVerdict: pv ? { verdict: str(pv.verdict), kind: str(pv.kind), attempt: Number.isFinite(attempt) ? attempt : null } : null,
    autoRetired: ar ? { rule: str(ar.rule), symbol: str(ar.symbol), definedIn: str(ar.definedIn) } : null,
    genuineStrong: /^\s*###\s*AC-\d+\b/m.test(resp) && /^\s*Strength:\s*Strong\b/mi.test(resp),
  };
}

// `replaces` as pipeline-ops record-index.js reads it: the ids a record says it replaces, from its array field and from its task text.
// Without duplicates and without the record's own id.
function replacedIdsOf(record) {
  const out = [];
  const seen = new Set();
  const add = (id) => {
    if (id !== record.id && !seen.has(id)) { seen.add(id); out.push(id); }
  };
  if (Array.isArray(record.replaces)) {
    for (const v of record.replaces) if (typeof v === 'string' && v !== '') add(v);
  }
  const pc = record.promptContext;
  let text = '';
  if (typeof pc === 'string') text = pc;
  else if (pc && typeof pc === 'object' && typeof pc.rawText === 'string') text = pc.rawText;
  for (const m of text.matchAll(/\breplaces\b[^.\n]{0,80}?\btask\s+((?:adhoc|brain-dump|HUB\d+)[A-Za-z0-9-]*-\d{13})\b/gi)) add(m[1]);
  return out;
}

// replaces = id && mergedAt ? replacedIdsOf(record) : []
function replacesOf(task) {
  const id = str(task.id);
  const mergedAt = str(task.mergedAt);
  return id && mergedAt ? replacedIdsOf(task) : [];
}

// factsOf plus `replaces`: the full row of one record.
function factsOfRecord(task, file) {
  return { ...factsOf(task, file), replaces: replacesOf(task) };
}

// Column name, kind. Kinds: text, bool (stored 0/1), json (stored as JSON text, NULL for null).
const FACT_COLUMNS = [
  ['file', 'text'], ['id', 'text'], ['title', 'text'], ['source', 'text'], ['domain', 'text'], ['createdAt', 'text'],
  ['terminalDisposition', 'text'], ['mergedAt', 'text'], ['hubId', 'text'], ['hubLabel', 'text'], ['parentHub', 'text'],
  ['stackedBranch', 'text'], ['pinnedWorker', 'bool'], ['humanQueued', 'bool'], ['premiumPriority', 'bool'],
  ['inertTargetReadmitted', 'bool'], ['requeuedForFixes', 'json'], ['supersededBy', 'json'], ['appliedBranch', 'text'],
  ['mergedSha', 'text'], ['rawTextHead', 'text'], ['brainDumpEntryId', 'text'], ['raisedFrom', 'text'], ['redoOf', 'text'],
  ['symbol', 'text'], ['definedIn', 'text'], ['derivedFrom', 'json'], ['priorVerdict', 'json'], ['autoRetired', 'json'],
  ['genuineStrong', 'bool'], ['replaces', 'json'],
];
const COL_NAMES = FACT_COLUMNS.map(([n]) => `"${n}"`).join(', ');
const COL_DEFS = FACT_COLUMNS.map(([n, k]) => `"${n}" ${k === 'bool' ? 'INTEGER' : 'TEXT'}`).join(', ');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS records (
    project TEXT NOT NULL,
    path TEXT NOT NULL,
    size INTEGER,
    mtimeMs REAL,
    ctimeMs REAL,
    ${COL_DEFS},
    PRIMARY KEY (project, path)
  );
`;

function encodeValue(kind, v) {
  if (v === undefined || v === null) return null;
  if (kind === 'bool') return v ? 1 : 0;
  if (kind === 'json') return JSON.stringify(v);
  return v;
}

function decodeValue(kind, v) {
  if (v === null || v === undefined) return null;
  if (kind === 'bool') return v === 1;
  if (kind === 'json') return JSON.parse(v);
  return v;
}

function defaultRead(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

// One database connection. Busy/locked errors are not damage; any other SQLite error, or a failed quick_check, is.
function openDb(indexFile) {
  const db = new DatabaseSync(indexFile);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec('PRAGMA journal_mode = WAL');
    const rows = db.prepare('PRAGMA quick_check').all();
    if (!(rows.length === 1 && rows[0].quick_check === 'ok')) {
      const err = new Error(`quick_check failed: ${JSON.stringify(rows).slice(0, 200)}`);
      err.code = FR_DAMAGED;
      throw err;
    }
    db.exec(SCHEMA);
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare("SELECT v FROM meta WHERE k = 'version'").get();
      if (!row || row.v !== String(INDEX_VERSION)) {
        db.exec('DELETE FROM records');
        db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('version', ?)").run(String(INDEX_VERSION));
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
      throw e;
    }
    return db;
  } catch (e) {
    try { db.close(); } catch { /* already closed */ }
    throw e;
  }
}

function isDamage(e) {
  if (e && e.code === FR_DAMAGED) return true;
  if (!e || e.code !== 'ERR_SQLITE_ERROR') return false;
  const primary = Number(e.errcode) & 0xff;
  return primary !== SQLITE_BUSY && primary !== SQLITE_LOCKED;
}

function removeIndexFiles(indexFile) {
  for (const f of [indexFile, `${indexFile}-wal`, `${indexFile}-shm`]) fs.rmSync(f, { force: true });
}

function openWithRecovery(indexFile, runId, log) {
  try {
    return openDb(indexFile);
  } catch (e) {
    if (!isDamage(e)) throw e;
    log(`finished-records: ${indexFile} is damaged (${e.message}); deleting it and rebuilding from the records [run ${runId}]`);
    removeIndexFiles(indexFile);
    return openDb(indexFile);
  }
}

// Brings one project's rows up to date with its folder. Returns nothing; rows are written only when something changed.
function syncProject(ctx, project) {
  const dir = ctx.projects[project];
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  } catch (e) {
    ctx.log(`finished-records: cannot list ${dir} (${e.code || e.message}); using the stored rows [run ${ctx.runId}]`);
    return;
  }
  const stored = new Map(
    ctx.db.prepare('SELECT path, size, mtimeMs, ctimeMs FROM records WHERE project = ?').all(project).map((r) => [r.path, r]),
  );
  const writes = [];
  const seen = new Set();
  for (const name of names) {
    const filePath = path.join(dir, name);
    let st;
    try { st = fs.statSync(filePath); } catch { continue; }
    const prev = stored.get(filePath);
    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs && prev.ctimeMs === st.ctimeMs) {
      seen.add(filePath);
      continue;
    }
    const task = ctx.readRecord(filePath);
    if (!task || typeof task !== 'object') {
      ctx.log(`finished-records: cannot read ${filePath}; skipped [run ${ctx.runId}]`);
      continue;
    }
    seen.add(filePath);
    writes.push({ path: filePath, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, facts: factsOfRecord(task, name) });
  }
  const gone = [...stored.keys()].filter((p) => !seen.has(p));
  if (writes.length === 0 && gone.length === 0) return;

  const upsert = ctx.db.prepare(
    `INSERT OR REPLACE INTO records (project, path, size, mtimeMs, ctimeMs, ${COL_NAMES}) VALUES (${Array(5 + FACT_COLUMNS.length).fill('?').join(', ')})`,
  );
  const remove = ctx.db.prepare('DELETE FROM records WHERE project = ? AND path = ?');
  ctx.db.exec('BEGIN IMMEDIATE');
  try {
    for (const w of writes) {
      upsert.run(project, w.path, w.size, w.mtimeMs, w.ctimeMs, ...FACT_COLUMNS.map(([n, k]) => encodeValue(k, w.facts[n])));
    }
    for (const p of gone) remove.run(project, p);
    ctx.db.exec('COMMIT');
  } catch (e) {
    try { ctx.db.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
    throw e;
  }
}

function selectFacts(db, project) {
  return db.prepare(`SELECT ${COL_NAMES} FROM records WHERE project = ? ORDER BY "file"`).all(project).map((row) => {
    const out = {};
    for (const [n, k] of FACT_COLUMNS) out[n] = decodeValue(k, row[n]);
    return out;
  });
}

// Opens (or creates, or rebuilds) the shared index. `projects` maps each project name to its folder of finished records.
// Throws FinishedRecordsOpenError when the index cannot be opened even after a rebuild.
function openFinishedRecords({ indexDir, projects = {}, runId = null, log = (line) => console.error(line), readRecord = defaultRead } = {}) {
  if (!indexDir) throw new FinishedRecordsOpenError('no index directory given', { runId });
  const indexFile = path.join(indexDir, INDEX_FILE_NAME);
  let db;
  try {
    fs.mkdirSync(indexDir, { recursive: true });
    db = openWithRecovery(indexFile, runId, log);
  } catch (e) {
    throw new FinishedRecordsOpenError(`cannot open the finished-records index ${indexFile}: ${e.message}`, { runId, indexFile, cause: e });
  }
  const ctx = { db, projects, runId, log, readRecord, indexFile };
  return {
    indexFile,
    readFactsByProject(project) {
      if (typeof projects[project] !== 'string') throw new Error(`finished-records: unknown project "${project}"`);
      try {
        syncProject(ctx, project);
        return selectFacts(db, project);
      } catch (e) {
        throw new FinishedRecordsOpenError(`cannot read the finished-records index for ${project}: ${e.message}`, { runId, indexFile, cause: e });
      }
    },
    close() {
      try { db.close(); } catch { /* already closed */ }
    },
  };
}

function readFactsByProject(handle, project) {
  return handle.readFactsByProject(project);
}

module.exports = {
  openFinishedRecords, readFactsByProject, FinishedRecordsOpenError,
  factsOfRecord, replacedIdsOf, INDEX_VERSION, INDEX_FILE_NAME,
};
