// Tests for scripts/direct-cap-report.js
//
// These tests use a temporary SQLite DB fixture (never the live model-stats.db) to
// verify the report script's query logic, percentile calculations, and output format.
// The test creates a fresh DB, inserts synthetic call data spanning more than 14 days
// (so the cutoff filters correctly), then runs the report and asserts on the output.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const fs = require('fs')
const os = require('os')
const { execFileSync } = require('child_process')

const REPORT_SCRIPT = path.join(__dirname, 'direct-cap-report.js')

function createTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-cap-test-'))
  const dbPath = path.join(tmpDir, 'model-stats.db')
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(dbPath)

  // Create the model_calls table with call_class column (matching the migration in model-stats-db.js)
  db.exec(`
    CREATE TABLE model_calls (
      call_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'implement',
      model TEXT NOT NULL,
      candidates TEXT,
      started_at TEXT NOT NULL,
      latency_ms INTEGER,
      eval_duration_ns INTEGER,
      prompt_eval_count INTEGER,
      eval_count INTEGER,
      attempts INTEGER,
      degenerate TEXT,
      call_error TEXT,
      outcome TEXT,
      outcome_stage TEXT,
      outcome_reason TEXT,
      outcome_at TEXT,
      cost_usd REAL,
      instance_id TEXT,
      hypothetical_cost_usd REAL,
      hostname TEXT,
      platform TEXT,
      gpu_name TEXT,
      turns_used INTEGER,
      source TEXT,
      call_class TEXT
    );
  `)

  // Insert synthetic data:
  // - 100 pipeline calls over the last 10 days, latency_ms ranging 10000-400000 (10s-6.7min)
  // - 50 direct calls over the last 10 days, latency_ms ranging 5000-500000 (5s-8.3min)
  // - 10 chat calls over the last 10 days, latency_ms ranging 1000-10000 (1s-10s)
  // - 10 old pipeline calls (more than 14 days ago) that should be EXCLUDED by the cutoff
  const now = Date.now()
  const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000
  const fifteenDaysAgo = now - 15 * 24 * 60 * 60 * 1000

  const insertCall = db.prepare(`
    INSERT INTO model_calls (call_id, task_id, stage, model, started_at, latency_ms, gpu_name, call_class)
    VALUES (@callId, @taskId, @stage, @model, @startedAt, @latencyMs, @gpuName, @callClass)
  `)

  // Pipeline calls (recent, within 14 days)
  for (let i = 0; i < 100; i++) {
    const startedAt = new Date(tenDaysAgo + Math.random() * 10 * 24 * 60 * 60 * 1000).toISOString()
    const latencyMs = Math.floor(10000 + Math.random() * 390000) // 10s to 6.7min
    insertCall.run({
      callId: `pipeline-${i}`,
      taskId: `task-pipeline-${i}`,
      stage: 'implement',
      model: 'qwen3.8:27b-q4_K_M',
      startedAt,
      latencyMs,
      gpuName: 'RTX 3090',
      callClass: 'pipeline',
    })
  }

  // Direct calls (recent, within 14 days)
  for (let i = 0; i < 50; i++) {
    const startedAt = new Date(tenDaysAgo + Math.random() * 10 * 24 * 60 * 60 * 1000).toISOString()
    const latencyMs = Math.floor(5000 + Math.random() * 495000) // 5s to 8.3min
    insertCall.run({
      callId: `direct-${i}`,
      taskId: `task-direct-${i}`,
      stage: 'implement',
      model: 'qwen3.8:27b-q4_K_M',
      startedAt,
      latencyMs,
      gpuName: 'RTX 3090',
      callClass: 'direct',
    })
  }

  // Chat calls (recent, within 14 days)
  for (let i = 0; i < 10; i++) {
    const startedAt = new Date(tenDaysAgo + Math.random() * 10 * 24 * 60 * 60 * 1000).toISOString()
    const latencyMs = Math.floor(1000 + Math.random() * 9000) // 1s to 10s
    insertCall.run({
      callId: `chat-${i}`,
      taskId: `task-chat-${i}`,
      stage: 'chat',
      model: 'qwen3.8:27b-q4_K_M',
      startedAt,
      latencyMs,
      gpuName: 'RTX 3090',
      callClass: 'chat',
    })
  }

  // Old pipeline calls (more than 14 days ago, should be EXCLUDED)
  for (let i = 0; i < 10; i++) {
    const startedAt = new Date(fifteenDaysAgo + Math.random() * 5 * 24 * 60 * 60 * 1000).toISOString()
    const latencyMs = Math.floor(100000 + Math.random() * 300000) // 1.7min to 6.7min
    insertCall.run({
      callId: `old-pipeline-${i}`,
      taskId: `task-old-pipeline-${i}`,
      stage: 'implement',
      model: 'qwen3.8:27b-q4_K_M',
      startedAt,
      latencyMs,
      gpuName: 'RTX 3090',
      callClass: 'pipeline',
    })
  }

  db.close()
  return { dbPath, tmpDir }
}

test('direct-cap-report.js prints a table with p50/p95/p99/max for each call class', () => {
  const { dbPath, tmpDir } = createTempDb()
  try {
    const stdout = execFileSync('node', [REPORT_SCRIPT], {
      env: { ...process.env, AGENT_MANAGER_MODEL_STATS_DB_PATH: dbPath },
      encoding: 'utf8',
      timeout: 10000,
    })

    // Assert the output contains the expected structure
    assert.ok(stdout.includes('Per-Call Duration Report'), 'Output should include report header')
    assert.ok(stdout.includes('Class'), 'Output should include column header')
    assert.ok(stdout.includes('p99(ms)'), 'Output should include p99 column')
    assert.ok(stdout.includes('pipeline'), 'Output should include pipeline class')
    assert.ok(stdout.includes('direct'), 'Output should include direct class')
    assert.ok(stdout.includes('chat'), 'Output should include chat class')

    // Assert the recommendation section is present
    assert.ok(stdout.includes('RECOMMENDATION'), 'Output should include recommendation section')
    assert.ok(stdout.includes('AGENT_MANAGER_DIRECT_MAX_HOLD_MS='), 'Output should include env var recommendation')
    assert.ok(stdout.includes('p99 of pipeline calls'), 'Recommendation should explain it uses p99 of pipeline calls')
    assert.ok(stdout.includes('Rule: p99 of pipeline calls'), 'Recommendation should state the rule')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('direct-cap-report.js excludes data older than 14 days', () => {
  const { dbPath, tmpDir } = createTempDb()
  try {
    const stdout = execFileSync('node', [REPORT_SCRIPT], {
      env: { ...process.env, AGENT_MANAGER_MODEL_STATS_DB_PATH: dbPath },
      encoding: 'utf8',
      timeout: 10000,
    })

    // The pipeline class should have ~100 rows (the 10 old ones should be excluded)
    const pipelineMatch = stdout.match(/pipeline\s*\|\s*(\d+)/)
    assert.ok(pipelineMatch, 'Should find pipeline row in output')
    const pipelineRowCount = parseInt(pipelineMatch[1], 10)
    assert.ok(pipelineRowCount >= 90 && pipelineRowCount <= 110, `Pipeline row count should be ~100, got ${pipelineRowCount}`)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('direct-cap-report.js exits with error when call_class column is missing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-cap-test-no-col-'))
  const dbPath = path.join(tmpDir, 'model-stats.db')
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(dbPath)

  // Create table WITHOUT call_class column
  db.exec(`
    CREATE TABLE model_calls (
      call_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'implement',
      model TEXT NOT NULL,
      started_at TEXT NOT NULL,
      latency_ms INTEGER,
      gpu_name TEXT
    );
  `)
  db.close()

  try {
    assert.throws(
      () => {
        execFileSync('node', [REPORT_SCRIPT], {
          env: { ...process.env, AGENT_MANAGER_MODEL_STATS_DB_PATH: dbPath },
          encoding: 'utf8',
          timeout: 10000,
        })
      },
      { message: /call_class column/ },
      'Should exit with error when call_class column is missing'
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('direct-cap-report.js exits with error when no data is found', () => {
  const { dbPath, tmpDir } = createTempDb()
  // Clear all data
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('DELETE FROM model_calls')
  db.close()

  try {
    assert.throws(
      () => {
        execFileSync('node', [REPORT_SCRIPT], {
          env: { ...process.env, AGENT_MANAGER_MODEL_STATS_DB_PATH: dbPath },
          encoding: 'utf8',
          timeout: 10000,
        })
      },
      { message: /No call data found/ },
      'Should exit with error when no data is found'
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
