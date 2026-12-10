#!/usr/bin/env node
// FF-3/3a: Measure the per-call cap for `direct` from model-stats.db
//
// This script queries model-stats.db for local-model call durations by call class,
// and reports p50/p95/p99 and the maximum for pipeline calls on the host GPU lane
// over the last 14 days. The p99 value is the recommended default for
// AGENT_MANAGER_DIRECT_MAX_HOLD_MS -- it's high enough that no legitimate pipeline-
// length call gets cut, but low enough that a runaway call (like the 7.7-minute
// round on 2026-11-25) is caught.
//
// Usage:
//   node scripts/direct-cap-report.js
//
// The script reads AGENT_MANAGER_MODEL_STATS_DB_PATH (default: model-stats.db in the
// pipeline dir or repo root, matching src/model-stats-db.js's own resolution). It
// prints a table to stdout and exits 0.

const path = require('path')
const { DatabaseSync } = require('node:sqlite')

const dbPath = process.env.AGENT_MANAGER_MODEL_STATS_DB_PATH ||
  path.join(
    process.env.AGENT_MANAGER_PIPELINE_DIR ||
      process.env.AGENT_MANAGER_REPO_ROOT ||
      process.cwd(),
    'model-stats.db'
  )

const DAYS_LOOKBACK = 14
const CUTOFF_DATE = new Date(Date.now() - DAYS_LOOKBACK * 24 * 60 * 60 * 1000)
  .toISOString()
  .replace('Z', '')
  .replace(/\.\d+$/, '')

try {
  const db = new DatabaseSync(dbPath)

  // Check if call_class column exists (it should, after the migration in model-stats-db.js)
  const hasCallClassColumn = db.prepare(
    `SELECT COUNT(*) AS c FROM pragma_table_info('model_calls') WHERE name = 'call_class'`
  ).get().c > 0

  if (!hasCallClassColumn) {
    console.error('ERROR: model_calls table lacks call_class column.')
    console.error('Run the pipeline at least once to trigger the migration, or update model-stats-db.js.')
    db.close()
    process.exit(1)
  }

  // Query call durations by call_class for the last 14 days, filtered to pipeline calls
  // on the host GPU lane (gpu_name is not null, which indicates a real GPU was used).
  // SQLite doesn't support PERCENTILE_CONT natively, so we fetch raw latency_ms values
  // and compute percentiles in JavaScript.
  const query = `
    SELECT
      call_class,
      latency_ms
    FROM model_calls
    WHERE started_at >= ?
      AND latency_ms IS NOT NULL
      AND gpu_name IS NOT NULL
    ORDER BY call_class, latency_ms
  `

  const allRows = db.prepare(query).all(CUTOFF_DATE)

  if (allRows.length === 0) {
    console.error(`No call data found for the last ${DAYS_LOOKBACK} days.`)
    console.error('Run the pipeline to generate some calls, then re-run this script.')
    db.close()
    process.exit(1)
  }

  // Group by call_class and compute percentiles
  const grouped = {}
  for (const row of allRows) {
    const cls = row.call_class || '(unknown)'
    if (!grouped[cls]) {
      grouped[cls] = []
    }
    grouped[cls].push(row.latency_ms)
  }

  function percentile(sortedArr, p) {
    if (sortedArr.length === 0) return 0
    const index = (p / 100) * (sortedArr.length - 1)
    const lower = Math.floor(index)
    const upper = Math.ceil(index)
    if (lower === upper) return sortedArr[lower]
    return sortedArr[lower] * (upper - index) + sortedArr[upper] * (index - lower)
  }

  const rows = Object.keys(grouped).sort().map(cls => {
    const sorted = grouped[cls].sort((a, b) => a - b)
    const count = sorted.length
    const min = sorted[0]
    const max = sorted[sorted.length - 1]
    const avg = sorted.reduce((sum, v) => sum + v, 0) / count
    return {
      call_class: cls,
      row_count: count,
      min_ms: min,
      max_ms: max,
      avg_ms: avg,
      p50_ms: percentile(sorted, 50),
      p95_ms: percentile(sorted, 95),
      p99_ms: percentile(sorted, 99),
    }
  })

  // Print the table
  console.log(`\nPer-Call Duration Report (last ${DAYS_LOOKBACK} days, cutoff: ${CUTOFF_DATE})`)
  console.log('='.repeat(100))
  console.log(
    `${'Class'.padEnd(12)} | ${'Rows'.padStart(6)} | ${'Min(ms)'.padStart(10)} | ${'Avg(ms)'.padStart(10)} | ${'Max(ms)'.padStart(10)} | ${'p50(ms)'.padStart(10)} | ${'p95(ms)'.padStart(10)} | ${'p99(ms)'.padStart(10)}`
  )
  console.log('-'.repeat(100))

  for (const row of rows) {
    console.log(
      `${String(row.call_class || '(unknown)').padEnd(12)} | ${String(row.row_count).padStart(6)} | ${String(row.min_ms || 0).padStart(10)} | ${String(Math.round(row.avg_ms || 0)).padStart(10)} | ${String(row.max_ms || 0).padStart(10)} | ${String(Math.round(row.p50_ms || 0)).padStart(10)} | ${String(Math.round(row.p95_ms || 0)).padStart(10)} | ${String(Math.round(row.p99_ms || 0)).padStart(10)}`
    )
  }

  console.log('-'.repeat(100))

  // Highlight the pipeline class if it exists
  const pipelineRow = rows.find(r => r.call_class === 'pipeline')
  if (pipelineRow) {
    console.log('')
    console.log('RECOMMENDATION:')
    console.log(`  AGENT_MANAGER_DIRECT_MAX_HOLD_MS=${Math.round(pipelineRow.p99_ms)}`)
    console.log(`  (p99 of pipeline calls over the last ${DAYS_LOOKBACK} days, ${pipelineRow.row_count} rows)`)
    console.log(`  Rule: p99 of pipeline calls, so no legitimate-length call is cut.`)
    console.log(`  Date range: ${CUTOFF_DATE} to ${new Date().toISOString().replace('Z', '').replace(/\.\d+$/, '')}`)
  } else {
    console.log('')
    console.log('WARNING: No "pipeline" class data found. The direct cap cannot be measured.')
    console.log('Ensure calls are being recorded with call_class="pipeline".')
  }

  db.close()
} catch (e) {
  console.error(`ERROR: ${e.message}`)
  process.exit(1)
}
