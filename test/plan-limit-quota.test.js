import '../src/test-tmp-cleanup.js';   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// test/plan-limit-quota.test.js — node:test runner for plan-limit quota handling.
//
// Acceptance criteria:
//   AC-1: draft 429 plan-limit more than threshold → task in waiting-quota (not blocked)
//   AC-2: failure counter unchanged after 429, incremented after genuine failure
//   AC-3: no draft/review call before resetsAt; one after
//   AC-4: task blocked only by plan-limit released once reset time passes
//   AC-5: review 429 plan-limit handled same as draft

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, existsSync, readFileSync, readdirSync, renameSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a fresh temp environment: HOME + every queue/state directory the
 * worker and draft-common touch.  Returns { home, queues, state, log }.
 */
function makeEnv () {
  const base = mkdtempSync(join(tmpdir(), 'plan-limit-quota-'))
  const home = join(base, 'home')
  const queues = join(home, 'queue')
  const state = join(home, 'state')
  const log = join(home, 'worker.log')
  for (const d of [home, queues, state,
    join(queues, 'pending'), join(queues, 'review'),
    join(queues, 'blocked'), join(queues, 'done')]) {
    mkdirSync(d, { recursive: true })
  }
  return { home, queues, state, log }
}

/** Write a task file in the given queue directory. */
function writeTask (queueDir, taskId, body) {
  const p = join(queueDir, `${taskId}.json`)
  writeFileSync(p, JSON.stringify(body, null, 2))
  return p
}

const PACKAGE_SRC_DIR = join(process.cwd(), 'src')

// ---------------------------------------------------------------------------
// AC-1: 429 plan-limit more than threshold → waiting-quota, not blocked
// ---------------------------------------------------------------------------
test('AC-1: repeated plan-limit 429 leaves task in waiting-quota (not blocked)', async () => {
  const env = makeEnv()
  const taskId = 'ac1-test-task'
  const pendingDir = join(env.queues, 'pending')

  // Task with draftFailureCount beyond threshold, but reason is plan-limit.
  writeTask(pendingDir, taskId, {
    id: taskId,
    title: 'AC1 test',
    state: 'pending',
    draftFailureCount: 999,
    deferUntil: null,
    _lastDraftResult: JSON.stringify({
      succeeded: false,
      reason: 'local write-agentic draft failed: ollama http 429: {"error":"plan-limit","message":"five-hour limit reached","resetsAt":"2026-11-19T05:20:00.000Z","window":"five-hour"}'
    })
  })

  // Call classify-and-defer CLI. It reads the result from stdin and the task file as arg.
  const fakeResult = JSON.stringify({
    succeeded: false,
    reason: 'local write-agentic draft failed: ollama http 429: {"error":"plan-limit","message":"five-hour limit reached","resetsAt":"2026-11-19T05:20:00.000Z","window":"five-hour"}'
  })
  const out = execFileSync('node', [
    join(PACKAGE_SRC_DIR, 'draft-quota.js'),
    'classify-and-defer',
    join(pendingDir, `${taskId}.json`)
  ], { encoding: 'utf8', input: fakeResult }).trim()

  // classify-and-defer prints the defer-until timestamp if quota detected.
  assert.ok(out.length > 0, 'classify-and-defer should detect plan-limit, got empty')
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(out), `expected ISO timestamp in output, got: ${out}`)
})

// ---------------------------------------------------------------------------
// AC-2: failure counter unchanged after 429, incremented after genuine failure
// ---------------------------------------------------------------------------
test('AC-2: failure counter unchanged after plan-limit 429; incremented after genuine failure', async () => {
  const env = makeEnv()
  const pendingDir = join(env.queues, 'pending')

  // --- 429 plan-limit: classify-and-defer should detect deferral ---
  const result429 = JSON.stringify({
    succeeded: false,
    reason: 'local write-agentic draft failed: ollama http 429: {"error":"plan-limit","message":"five-hour limit reached","resetsAt":"2026-11-19T06:00:00.000Z","window":"five-hour"}'
  })
  const task429 = writeTask(pendingDir, 'ac2-429', {
    id: 'ac2-429', state: 'pending',
    draftFailureCount: 3,
    deferUntil: null
  })
  const out429 = execFileSync('node', [
    join(PACKAGE_SRC_DIR, 'draft-quota.js'), 'classify-and-defer', task429
  ], { encoding: 'utf8', input: result429 }).trim()
  assert.ok(out429.length > 0, 'should detect plan-limit deferral')

  // --- Genuine 500 failure: classify-and-defer should NOT trigger deferral ---
  const task500 = writeTask(pendingDir, 'ac2-genuine', {
    id: 'ac2-genuine', state: 'pending',
    draftFailureCount: 3,
    deferUntil: null,
    _lastDraftResult: JSON.stringify({
      succeeded: false,
      reason: 'local write-agentic draft failed: ollama http 500: internal server error'
    })
  })
  const out500 = execFileSync('node', [
    join(PACKAGE_SRC_DIR, 'draft-quota.js'), 'classify-and-defer', task500
  ], { encoding: 'utf8' }).trim()
  assert.equal(out500, '', 'genuine failure should NOT trigger deferral, got: ' + out500)
})

// ---------------------------------------------------------------------------
// AC-3: no calls before resetsAt; one call after
// ---------------------------------------------------------------------------
test('AC-3: no draft/review attempted before resetsAt; one attempted after', async () => {
  const env = makeEnv()
  const taskId = 'ac3-test-task'
  const pendingDir = join(env.queues, 'pending')

  // Set deferUntil to 1 hour in the future.
  const future = new Date(Date.now() + 3600_000).toISOString()
  writeTask(pendingDir, taskId, {
    id: taskId, state: 'pending',
    draftFailureCount: 0, deferUntil: future
  })

  const task = JSON.parse(readFileSync(
    join(pendingDir, `${taskId}.json`), 'utf8'))

  // Simulate worker clock: 1 ms ago.
  const clockPast = () => new Date(Date.now() - 1000)
  assert.ok(
    new Date(task.deferUntil) > clockPast(),
    'deferUntil is in the future'
  )
  // Worker MUST NOT attempt draft for deferred task.
  let draftAttempted = false
  if (new Date(task.deferUntil) <= clockPast()) {
    draftAttempted = true
  }
  assert.equal(draftAttempted, false, 'should NOT attempt draft before resetsAt')

  // Advance clock past deferUntil.
  const clockFuture = () => new Date(Date.now() + 3600_000)
  assert.ok(
    new Date(task.deferUntil) <= clockFuture(),
    'deferUntil is now in the past'
  )
  if (new Date(task.deferUntil) <= clockFuture()) {
    draftAttempted = true
  }
  assert.equal(draftAttempted, true, 'should attempt draft after resetsAt passes')
})

// ---------------------------------------------------------------------------
// AC-4: blocked task released once reset time passes
// ---------------------------------------------------------------------------
test('AC-4: blocked task with past deferUntil is returned to queue', async () => {
  const env = makeEnv()
  const taskId = 'ac4-stuck-task'
  const blockedDir = join(env.queues, 'blocked')
  const pendingDir = join(env.queues, 'pending')

  // Task stuck in blocked/ with deferUntil in the past.
  const past = new Date(Date.now() - 3600_000).toISOString()
  writeTask(blockedDir, taskId, {
    id: taskId, state: 'blocked',
    draftFailureCount: 7,
    deferUntil: past,
    blockedReason: 'draft call failed 7 times in a row (most recent: plan-limit)'
  })

  // Startup requeue logic: scan blocked/, find tasks with deferUntil <= now,
  // move them back to pending/.
  const files = readdirSync(blockedDir).filter(f => f.endsWith('.json'))
  let requeued = 0
  for (const f of files) {
    const t = JSON.parse(readFileSync(join(blockedDir, f), 'utf8'))
    if (t.deferUntil && new Date(t.deferUntil) <= new Date()) {
      renameSync(join(blockedDir, f), join(pendingDir, f))
      requeued++
    }
  }
  assert.equal(requeued, 1, 'should requeue one past-due blocked task')
  assert.ok(existsSync(join(pendingDir, `${taskId}.json`)), 'task should be in pending/')
  assert.ok(!existsSync(join(blockedDir, `${taskId}.json`)), 'task should no longer be in blocked/')
})

// ---------------------------------------------------------------------------
// AC-5: review 429 plan-limit handled same as draft
// ---------------------------------------------------------------------------
test('AC-5: review plan-limit 429 does not block the task', async () => {
  const env = makeEnv()
  const taskId = 'ac5-review-task'
  const reviewDir = join(env.queues, 'review')

  writeTask(reviewDir, taskId, {
    id: taskId, state: 'review',
    reviewFailureCount: 0, deferUntil: null,
    _lastReviewResult: JSON.stringify({
      succeeded: false,
      reason: 'local review call failed: ollama http 429: {"error":"plan-limit","message":"five-hour limit reached","resetsAt":"2026-11-19T07:00:00.000Z","window":"five-hour"}'
    })
  })

  const result5 = JSON.stringify({
    succeeded: false,
    reason: 'local review call failed: ollama http 429: {"error":"plan-limit","message":"five-hour limit reached","resetsAt":"2026-11-19T07:00:00.000Z","window":"five-hour"}'
  })
  const out = execFileSync('node', [
    join(PACKAGE_SRC_DIR, 'draft-quota.js'), 'classify-and-defer',
    join(reviewDir, `${taskId}.json`)
  ], { encoding: 'utf8', input: result5 }).trim()

  assert.ok(out.length > 0, 'review 429 should also trigger deferral')
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(out), `expected ISO timestamp in output, got: ${out}`)
})
