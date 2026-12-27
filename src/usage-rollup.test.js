'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { DatabaseSync } = require('node:sqlite')
const { catchUp, rebuild, reconcile } = require('./usage-rollup')

let seq = 0

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-rollup-test-'))
  const ledgerRoot = path.join(dir, 'ledgers')
  fs.mkdirSync(path.join(ledgerRoot, 'gw1'), { recursive: true })
  fs.mkdirSync(path.join(ledgerRoot, 'gwx'), { recursive: true })
  const mapPath = path.join(dir, 'map.json')
  fs.writeFileSync(mapPath, JSON.stringify({ gw1: 'acct-one' }))
  return {
    dir,
    ledgerRoot,
    mapPath,
    dbPath: path.join(dir, 'rollup.db'),
    file: name => path.join(ledgerRoot, name, 'spend-ledger.jsonl'),
  }
}

const row = (over = {}) => ({
  timestamp: '2026-12-22T10:15:00Z',
  account: 'acct-one',
  accountSource: 'recorded',
  model: 'm1',
  consumer: 'c1',
  taskClass: 't1',
  endpoint: '/v1/messages',
  ok: true,
  inputTokens: 10,
  outputTokens: 5,
  costUsd: 0.5,
  ...over,
})
const line = o => JSON.stringify(o) + '\n'

function snapshot(dbPath) {
  const db = new DatabaseSync(dbPath)
  try {
    return JSON.stringify(db.prepare(
      'SELECT * FROM buckets ORDER BY hour_utc, account, account_source, model, consumer, task_class, endpoint',
    ).all())
  } finally {
    db.close()
  }
}

function query(dbPath, sql) {
  const db = new DatabaseSync(dbPath)
  try {
    return JSON.parse(JSON.stringify(db.prepare(sql).all()))
  } finally {
    db.close()
  }
}

function totalCalls(dbPath) {
  return query(dbPath, 'SELECT COALESCE(SUM(calls), 0) AS c FROM buckets')[0].c
}

function assertMatchesRebuild(c) {
  seq++
  const other = path.join(c.dir, `rebuilt-${seq}.db`)
  rebuild({ ...c, dbPath: other })
  assert.equal(snapshot(c.dbPath), snapshot(other))
}

test('incremental catch-up equals a full rebuild', () => {
  const c = setup()
  fs.writeFileSync(c.file('gw1'), line(row()) + line(row({ model: 'm2', timestamp: '2026-12-22T11:00:00Z' })))
  catchUp(c)
  fs.appendFileSync(c.file('gw1'), line(row({ costUsd: undefined })) + line(row({ ok: false, status: 'error' })))
  fs.writeFileSync(c.file('gwx'), line(row({ account: undefined, consumer: 'c9' })))
  catchUp(c)
  const incremental = snapshot(c.dbPath)
  assert.notEqual(incremental, '[]')
  assertMatchesRebuild(c)
})

test('torn line is skipped until completed, and garbage lines are counted', () => {
  const c = setup()
  const f = c.file('gw1')
  const full = JSON.stringify(row({ inputTokens: 7 }))
  fs.writeFileSync(f, line(row()) + full.slice(0, 20))
  let r = catchUp(c)
  assert.equal(totalCalls(c.dbPath), 1)
  assert.equal(r.skipped, 0)
  fs.appendFileSync(f, full.slice(20) + '\n')
  catchUp(c)
  assert.equal(totalCalls(c.dbPath), 2)
  fs.appendFileSync(f, 'not json\n' + line(row()))
  r = catchUp(c)
  assert.equal(r.skipped, 1)
  assert.equal(totalCalls(c.dbPath), 3)
})

test('old rows without account are inferred from the mapping or left unattributed', () => {
  const c = setup()
  fs.writeFileSync(c.file('gw1'), line(row({ account: undefined })) + line(row()))
  fs.writeFileSync(c.file('gwx'), line(row({ account: undefined })))
  catchUp(c)
  const rows = query(c.dbPath, 'SELECT DISTINCT account, account_source FROM buckets ORDER BY account, account_source')
  assert.deepEqual(rows, [
    { account: 'acct-one', account_source: 'inferred' },
    { account: 'acct-one', account_source: 'recorded' },
    { account: 'unattributed', account_source: 'unattributed' },
  ])
})

test('a truncated or replaced ledger is re-read so the result matches a rebuild', () => {
  const c = setup()
  const f = c.file('gw1')
  fs.writeFileSync(f, line(row()) + line(row({ model: 'm2' })))
  catchUp(c)
  // shrink in place
  fs.writeFileSync(f, line(row({ model: 'm3' })))
  catchUp(c)
  assertMatchesRebuild(c)
  // replace by rename: new inode, longer content
  const tmp = path.join(c.dir, 'new.jsonl')
  fs.writeFileSync(tmp, line(row({ model: 'm4' })) + line(row({ model: 'm4', timestamp: '2026-12-22T12:00:00Z' })) + line(row({ model: 'm5' })))
  fs.renameSync(tmp, f)
  catchUp(c)
  assertMatchesRebuild(c)
  // same-size-or-larger rewrite that changes the head
  fs.writeFileSync(f, line(row({ timestamp: '2026-12-22T13:15:00Z', model: 'm6' })) + line(row({ model: 'm6' })) + line(row({ model: 'm6' })))
  catchUp(c)
  assertMatchesRebuild(c)
})

test('rows without costUsd leave the cost sum and cost row count unchanged', () => {
  const c = setup()
  fs.writeFileSync(c.file('gw1'), line(row({ costUsd: undefined })))
  catchUp(c)
  const sumSql = 'SELECT SUM(cost_usd_sum) AS s, SUM(cost_usd_rows) AS n FROM buckets'
  assert.deepEqual(query(c.dbPath, sumSql)[0], { s: 0, n: 0 })
  fs.appendFileSync(c.file('gw1'), line(row({ costUsd: 0.25 })))
  catchUp(c)
  assert.deepEqual(query(c.dbPath, sumSql)[0], { s: 0.25, n: 1 })
})

test('rebuild run twice gives identical bucket rows', () => {
  const c = setup()
  fs.writeFileSync(c.file('gw1'), line(row()) + line(row({ model: 'm2' })))
  fs.writeFileSync(c.file('gwx'), line(row({ account: undefined })))
  rebuild(c)
  const first = snapshot(c.dbPath)
  rebuild(c)
  assert.equal(snapshot(c.dbPath), first)
})

test('reconcile counts a deliberately corrupted bucket, then reports zero', () => {
  const c = setup()
  fs.writeFileSync(c.file('gw1'), line(row()) + line(row({ model: 'm2' })))
  catchUp(c)
  const db = new DatabaseSync(c.dbPath)
  db.exec('UPDATE buckets SET calls = 99 WHERE rowid = (SELECT MIN(rowid) FROM buckets)')
  db.close()
  assert.equal(reconcile(c), 1)
  assert.equal(reconcile(c), 0)
  assertMatchesRebuild(c)
})
