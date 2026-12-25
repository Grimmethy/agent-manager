'use strict'
// Usage rollup (FF-2/2a): a disposable hourly rollup of every cloud-providers spend ledger.
//
// Sources: <ledgerRoot>/*/spend-ledger.jsonl, one ledger per directory (generic, not per account).
// Config (env, read at call time):
//   AGENT_MANAGER_LEDGER_ROOT             ledger root (default ~/.local/state/cloud-providers)
//   AGENT_MANAGER_USAGE_ACCOUNT_MAP_PATH  owner-maintained JSON object { "<ledger dir name>": "<account>" },
//                                         kept outside the repo (default <pipelineDir>/usage-account-map.json)
//   AGENT_MANAGER_USAGE_ROLLUP_DB_PATH    rollup DB (default <pipelineDir>/usage-rollup.db)
//   pipelineDir = AGENT_MANAGER_PIPELINE_DIR || AGENT_MANAGER_REPO_ROOT, as in src/model-stats-db.js.
//
// Row fields read from each JSON line (gateway-written; assumed names, verify against a live ledger):
//   timestamp (or ts), account, accountSource, model, consumer, taskClass, endpoint,
//   ok (boolean) or status ('error'/'failed' = failed), inputTokens, outputTokens, costUsd.
//
// Tables: buckets (hourly, keyed by hour_utc, account, account_source, model, consumer, task_class,
// endpoint; absent key values stored as '') and ledger_offsets (per-file byte offset, dev/ino and a
// hash of the first bytes, used to detect replacement and shrink).
//
// Triggers: catchUp() is called when the Usage tab opens. It reads only appended bytes. A file that
// shrank, was replaced, or disappeared triggers a full rebuild, because aggregates cannot subtract a
// replaced file's old contribution. reconcile() is on demand only: it re-reads every ledger in full,
// so it is not scheduled. rebuild() deletes the DB and rebuilds it from the raw ledgers.
//
// node:sqlite is used (not better-sqlite3) for the same noexec-mount reason as src/model-stats-db.js.

const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { DatabaseSync } = require('node:sqlite')

const HEAD_BYTES = 64
const KEY_COLS = ['hour_utc', 'account', 'account_source', 'model', 'consumer', 'task_class', 'endpoint']
const SUM_COLS = ['calls', 'ok_calls', 'failed_calls', 'input_tokens', 'output_tokens', 'cost_usd_sum', 'cost_usd_rows']
const ALL_COLS = KEY_COLS.concat(SUM_COLS)
const PLACEHOLDERS = ALL_COLS.map(() => '?').join(', ')
const UPSERT_SQL =
  `INSERT INTO buckets (${ALL_COLS.join(', ')}) VALUES (${PLACEHOLDERS}) ` +
  `ON CONFLICT(${KEY_COLS.join(', ')}) DO UPDATE SET ` +
  SUM_COLS.map(c => `${c} = ${c} + excluded.${c}`).join(', ')
const REPLACE_SQL = `INSERT OR REPLACE INTO buckets (${ALL_COLS.join(', ')}) VALUES (${PLACEHOLDERS})`
const DELETE_SQL = `DELETE FROM buckets WHERE ${KEY_COLS.map(c => `${c} = ?`).join(' AND ')}`
const OFFSET_SQL =
  'INSERT OR REPLACE INTO ledger_offsets (file_path, dev, ino, byte_offset, size_seen, head_hash) VALUES (?,?,?,?,?,?)'

function resolvePaths(opts = {}) {
  const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR || process.env.AGENT_MANAGER_REPO_ROOT || process.cwd()
  return {
    ledgerRoot: opts.ledgerRoot || process.env.AGENT_MANAGER_LEDGER_ROOT ||
      path.join(os.homedir(), '.local', 'state', 'cloud-providers'),
    mapPath: opts.mapPath || process.env.AGENT_MANAGER_USAGE_ACCOUNT_MAP_PATH ||
      path.join(pipelineDir, 'usage-account-map.json'),
    dbPath: opts.dbPath || process.env.AGENT_MANAGER_USAGE_ROLLUP_DB_PATH ||
      path.join(pipelineDir, 'usage-rollup.db'),
  }
}

function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE IF NOT EXISTS buckets (
      hour_utc TEXT NOT NULL,
      account TEXT NOT NULL,
      account_source TEXT NOT NULL,
      model TEXT NOT NULL,
      consumer TEXT NOT NULL,
      task_class TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0,
      ok_calls INTEGER NOT NULL DEFAULT 0,
      failed_calls INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd_sum REAL NOT NULL DEFAULT 0,
      cost_usd_rows INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (hour_utc, account, account_source, model, consumer, task_class, endpoint)
    );
    CREATE TABLE IF NOT EXISTS ledger_offsets (
      file_path TEXT PRIMARY KEY,
      dev INTEGER,
      ino INTEGER,
      byte_offset INTEGER NOT NULL DEFAULT 0,
      size_seen INTEGER NOT NULL DEFAULT 0,
      head_hash TEXT NOT NULL DEFAULT ''
    );
  `)
  return db
}

// Ledger files directly under each subdirectory of ledgerRoot. A file whose stat fails for a reason
// other than ENOENT is still listed (so it is not treated as deleted); the caller reports it.
function listLedgers(ledgerRoot) {
  let entries
  try {
    entries = fs.readdirSync(ledgerRoot, { withFileTypes: true })
  } catch (e) {
    if (e.code === 'ENOENT') return []
    throw e
  }
  const files = []
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const file = path.join(ledgerRoot, ent.name, 'spend-ledger.jsonl')
    try {
      fs.statSync(file)
      files.push(file)
    } catch (e) {
      if (e.code !== 'ENOENT') files.push(file)
    }
  }
  return files.sort()
}

function loadMapping(mapPath) {
  try {
    const m = JSON.parse(fs.readFileSync(mapPath, 'utf8'))
    if (m && typeof m === 'object' && !Array.isArray(m)) return m
    console.error(`usage-rollup: mapping file ${mapPath} is not a JSON object; unkeyed rows go to unattributed`)
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error(`usage-rollup: mapping file ${mapPath} unreadable (${e.message}); unkeyed rows go to unattributed`)
    }
  }
  return {}
}

// SHA-1 of the first min(n, HEAD_BYTES) bytes. Detects a same-inode rewrite that changed the head.
function headHash(file, n) {
  const want = Math.min(n, HEAD_BYTES)
  if (want <= 0) return ''
  const buf = Buffer.alloc(want)
  const fd = fs.openSync(file, 'r')
  let got = 0
  try {
    got = fs.readSync(fd, buf, 0, want, 0)
  } finally {
    fs.closeSync(fd)
  }
  return crypto.createHash('sha1').update(buf.subarray(0, got)).digest('hex')
}

function newAcc() {
  return { buckets: new Map(), rows: 0, skipped: 0 }
}

function str(v) {
  return typeof v === 'string' ? v : (v == null ? '' : String(v))
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function bucketFor(acc, key) {
  const k = KEY_COLS.map(c => key[c]).join('\u0001')
  let b = acc.buckets.get(k)
  if (!b) {
    b = Object.assign({}, key, {
      calls: 0, ok_calls: 0, failed_calls: 0,
      input_tokens: 0, output_tokens: 0, cost_usd_sum: 0, cost_usd_rows: 0,
    })
    acc.buckets.set(k, b)
  }
  return b
}

function addLine(acc, text, dirName, mapping) {
  const line = text.trim()
  if (!line) return
  let row
  try {
    row = JSON.parse(line)
  } catch {
    acc.skipped++
    return
  }
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    acc.skipped++
    return
  }
  const when = new Date(row.timestamp ?? row.ts)
  if (Number.isNaN(when.getTime())) {
    acc.skipped++
    return
  }
  let account
  let accountSource
  if (typeof row.account === 'string' && row.account !== '') {
    account = row.account
    accountSource = typeof row.accountSource === 'string' ? row.accountSource : ''
  } else if (Object.prototype.hasOwnProperty.call(mapping, dirName) &&
    typeof mapping[dirName] === 'string' && mapping[dirName] !== '') {
    account = mapping[dirName]
    accountSource = 'inferred'
  } else {
    account = 'unattributed'
    accountSource = 'unattributed'
  }
  const b = bucketFor(acc, {
    hour_utc: `${when.toISOString().slice(0, 13)}:00:00Z`,
    account,
    account_source: accountSource,
    model: str(row.model),
    consumer: str(row.consumer),
    task_class: str(row.taskClass),
    endpoint: str(row.endpoint),
  })
  const failed = row.ok === false || ['error', 'failed', 'fail'].includes(str(row.status).toLowerCase())
  b.calls += 1
  if (failed) b.failed_calls += 1
  else b.ok_calls += 1
  b.input_tokens += num(row.inputTokens)
  b.output_tokens += num(row.outputTokens)
  // Only a real recorded cost counts toward the sum; absent costUsd never becomes 0 USD.
  if (typeof row.costUsd === 'number' && Number.isFinite(row.costUsd)) {
    b.cost_usd_sum += row.costUsd
    b.cost_usd_rows += 1
  }
  acc.rows++
}

// Reads ledger bytes [start, end). Only complete lines (up to the last newline) are consumed; a torn
// trailing line is left for the next run. Returns the offset to resume from.
function readSpan(file, start, end, acc, dirName, mapping) {
  if (end <= start) return start
  const buf = Buffer.alloc(end - start)
  const fd = fs.openSync(file, 'r')
  let got = 0
  try {
    got = fs.readSync(fd, buf, 0, buf.length, start)
  } finally {
    fs.closeSync(fd)
  }
  const body = buf.subarray(0, got)
  const lastNl = body.lastIndexOf(0x0a)
  if (lastNl < 0) return start
  for (const text of body.subarray(0, lastNl).toString('utf8').split('\n')) {
    addLine(acc, text, dirName, mapping)
  }
  return start + lastNl + 1
}

// Reads every file's appended span (or from zero when fromZero) and writes buckets and offsets in one
// transaction. Files that cannot be read are skipped and keep their previous offset.
function applyRun(db, { files, saved, mapping, fromZero }) {
  const acc = newAcc()
  const offsets = []
  let readErrors = 0
  for (const { file, st } of files) {
    const prev = fromZero ? 0 : (saved.get(file)?.byte_offset ?? 0)
    try {
      const size = Number(st.size)
      const consumed = readSpan(file, prev, size, acc, path.basename(path.dirname(file)), mapping)
      offsets.push({
        file,
        dev: Number(st.dev),
        ino: Number(st.ino),
        consumed,
        size,
        head: headHash(file, consumed),
      })
    } catch (e) {
      readErrors++
      console.error(`usage-rollup: cannot read ${file}: ${e.message}`)
    }
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    if (fromZero) {
      db.exec('DELETE FROM buckets')
      db.exec('DELETE FROM ledger_offsets')
    }
    const up = db.prepare(UPSERT_SQL)
    for (const b of acc.buckets.values()) up.run(...ALL_COLS.map(c => b[c]))
    const off = db.prepare(OFFSET_SQL)
    for (const o of offsets) off.run(o.file, o.dev, o.ino, o.consumed, o.size, o.head)
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  return { rows: acc.rows, skipped: acc.skipped, readErrors, buckets: acc.buckets.size }
}

function headMismatch(file, saved) {
  try {
    return headHash(file, saved.byte_offset) !== saved.head_hash
  } catch {
    return false // unreadable: readSpan reports it; not a reason to rebuild
  }
}

// Catch-up on Usage-tab open. Incremental unless a ledger shrank, was replaced, disappeared, or its
// head changed, in which case the whole rollup is rebuilt from zero.
function catchUp(opts = {}) {
  const started = Date.now()
  const p = resolvePaths(opts)
  const db = openDb(p.dbPath)
  try {
    const listed = listLedgers(p.ledgerRoot)
    const listedSet = new Set(listed)
    const saved = new Map(
      db.prepare('SELECT file_path, dev, ino, byte_offset, head_hash FROM ledger_offsets').all()
        .map(r => [r.file_path, r]),
    )
    const files = []
    let statErrors = 0
    for (const file of listed) {
      try {
        files.push({ file, st: fs.statSync(file) })
      } catch (e) {
        statErrors++
        console.error(`usage-rollup: cannot stat ${file}: ${e.message}`)
      }
    }
    let needRebuild = !!opts.forceRebuild || [...saved.keys()].some(f => !listedSet.has(f))
    if (!needRebuild) {
      for (const { file, st } of files) {
        const r = saved.get(file)
        if (!r) continue
        if (r.dev !== Number(st.dev) || r.ino !== Number(st.ino) ||
          Number(st.size) < r.byte_offset || headMismatch(file, r)) {
          needRebuild = true
          break
        }
      }
    }
    const mapping = loadMapping(p.mapPath)
    const run = applyRun(db, { files, saved, mapping, fromZero: needRebuild })
    const elapsedMs = Date.now() - started
    const readErrors = statErrors + run.readErrors
    console.log(`usage-rollup: catch-up rebuilt=${needRebuild} files=${files.length} rows=${run.rows} ` +
      `skipped=${run.skipped} readErrors=${readErrors} elapsedMs=${elapsedMs}`)
    return { rebuilt: needRebuild, files: files.length, rows: run.rows, skipped: run.skipped, readErrors, elapsedMs }
  } finally {
    db.close()
  }
}

// Deletes the derived DB (the raw ledgers are never touched) and rebuilds it from the ledgers.
function rebuild(opts = {}) {
  const p = resolvePaths(opts)
  for (const f of [p.dbPath, `${p.dbPath}-journal`, `${p.dbPath}-wal`, `${p.dbPath}-shm`]) {
    try {
      fs.unlinkSync(f)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
  }
  return catchUp({ ...opts, ...p, forceRebuild: true })
}

function keyOf(obj) {
  return KEY_COLS.map(c => obj[c]).join('\u0001')
}

function differs(cur, b) {
  return SUM_COLS.some(c => (c === 'cost_usd_sum' ? Math.abs(cur[c] - b[c]) > 1e-9 : cur[c] !== b[c]))
}

// Recomputes every bucket from the raw ledgers, compares with the DB, and fixes differences. Returns
// the number of corrections (also logged). Aborts without changes if any ledger cannot be read, since
// missing rows would then look like drift and be deleted.
function reconcile(opts = {}) {
  const started = Date.now()
  const p = resolvePaths(opts)
  const db = openDb(p.dbPath)
  try {
    const mapping = loadMapping(p.mapPath)
    const acc = newAcc()
    const offsets = []
    let readErrors = 0
    for (const file of listLedgers(p.ledgerRoot)) {
      try {
        const st = fs.statSync(file)
        const size = Number(st.size)
        const consumed = readSpan(file, 0, size, acc, path.basename(path.dirname(file)), mapping)
        offsets.push({ file, dev: Number(st.dev), ino: Number(st.ino), consumed, size, head: headHash(file, consumed) })
      } catch (e) {
        readErrors++
        console.error(`usage-rollup: cannot read ${file}: ${e.message}`)
      }
    }
    if (readErrors > 0) {
      throw new Error(`reconcile aborted: ${readErrors} ledger(s) unreadable; nothing changed`)
    }
    let corrections = 0
    db.exec('BEGIN IMMEDIATE')
    try {
      const existing = new Map(
        db.prepare(`SELECT ${ALL_COLS.join(', ')} FROM buckets`).all().map(r => [keyOf(r), r]),
      )
      const replace = db.prepare(REPLACE_SQL)
      for (const [k, b] of acc.buckets) {
        const cur = existing.get(k)
        if (!cur || differs(cur, b)) {
          replace.run(...ALL_COLS.map(c => b[c]))
          corrections++
        }
        existing.delete(k)
      }
      const del = db.prepare(DELETE_SQL)
      for (const r of existing.values()) {
        del.run(...KEY_COLS.map(c => r[c]))
        corrections++
      }
      db.exec('DELETE FROM ledger_offsets')
      const off = db.prepare(OFFSET_SQL)
      for (const o of offsets) off.run(o.file, o.dev, o.ino, o.consumed, o.size, o.head)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    console.log(`usage-rollup: reconcile corrections=${corrections} buckets=${acc.buckets.size} ` +
      `elapsedMs=${Date.now() - started}`)
    return corrections
  } finally {
    db.close()
  }
}

module.exports = { catchUp, rebuild, reconcile, resolvePaths }

if (require.main === module) {
  const cmd = process.argv[2] || 'catch-up'
  try {
    if (cmd === 'catch-up') catchUp()
    else if (cmd === 'rebuild') rebuild()
    else if (cmd === 'reconcile') reconcile()
    else {
      console.error('usage: node src/usage-rollup.js [catch-up|rebuild|reconcile]')
      process.exitCode = 2
    }
  } catch (e) {
    console.error(`usage-rollup: ${cmd} failed: ${e.message}`)
    process.exitCode = 1
  }
}
