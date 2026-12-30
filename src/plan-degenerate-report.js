'use strict';

// Read-only census of degenerate plan-pass attempts on one lane (default worker-p40).
//
// Walks the task JSON files in the queue folders the caller passes, keeps every draftAttempts entry whose plan.degenerate is set and whose
// attempt.lane matches, and returns one row per attempt. Never writes, never calls a model, never prints plan.text.
//
// Fields the draft-attempt record does NOT carry (verified in src/draft-attempt-record.js recordPlan) print as 'not recorded' rather than a guess:
// think mode and plan prompt size. attempt.lane is set by beginDraftAttempt from AGENT_MANAGER_INSTANCE_ID; an attempt without one is counted
// as unknownLane and left out of the rows.
//
// Note: recordPlan stores plan.chars = 0 for a degenerate plan, so planChars is 0 on every degenerate row. overCap therefore reads false on
// those rows; it is only meaningful for a plan that was recorded with text.

const fs = require('fs');
const path = require('path');
const { PLAN_TEXT_CAP } = require('./draft-attempt-record.js');

const NOT_RECORDED = 'not recorded';
const DEGENERATE_LABEL_CAP = 80;

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function taskFilesIn(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((n) => n.endsWith('.json')).map((n) => path.join(dir, n));
}

function pick(value, fallback) {
  return value === undefined || value === null ? fallback : value;
}

// Returns { rows, skipped, tasksScanned, unknownLane, lane, capChars }.
function planDegenerateReport({ queueDirs = [], lane = 'worker-p40', capChars = PLAN_TEXT_CAP } = {}) {
  const rows = [];
  let skipped = 0;
  let tasksScanned = 0;
  let unknownLane = 0;
  for (const dir of queueDirs) {
    for (const file of taskFilesIn(dir)) {
      let task;
      try {
        task = readJsonFile(file);
      } catch {
        skipped += 1;
        continue;
      }
      if (!task || typeof task !== 'object') {
        skipped += 1;
        continue;
      }
      tasksScanned += 1;
      const attempts = Array.isArray(task.draftAttempts) ? task.draftAttempts : [];
      for (const attempt of attempts) {
        if (!attempt || typeof attempt !== 'object' || !attempt.plan || !attempt.plan.degenerate) continue;
        if (!attempt.lane) {
          unknownLane += 1;
          continue;
        }
        if (attempt.lane !== lane) continue;
        const plan = attempt.plan;
        const planChars = Number.isFinite(plan.chars) ? plan.chars : null;
        rows.push({
          taskId: task.id || path.basename(file, '.json'),
          attemptNo: pick(attempt.attemptNo, NOT_RECORDED),
          planChars: pick(planChars, NOT_RECORDED),
          planAttempts: pick(plan.attempts, NOT_RECORDED),
          capChars,
          overCap: planChars !== null && planChars >= capChars,
          thinking: pick(plan.thinking, NOT_RECORDED),
          promptChars: pick(plan.promptChars, NOT_RECORDED),
          outcome: pick(attempt.outcome, NOT_RECORDED),
          degenerate: String(plan.degenerate).slice(0, DEGENERATE_LABEL_CAP),
        });
      }
    }
  }
  return { rows, skipped, tasksScanned, unknownLane, lane, capChars };
}

function formatReport(report) {
  const lines = [];
  lines.push(`lane=${report.lane} capChars=${report.capChars} tasksScanned=${report.tasksScanned} degenerateRows=${report.rows.length} skipped=${report.skipped} unknownLane=${report.unknownLane}`);
  if (report.rows.length === 0) {
    lines.push('(no degenerate plan attempts on this lane)');
    return lines.join('\n');
  }
  lines.push('task\tattempt\tplanChars\tplanAttempts\tcapChars\toverCap\tthinking\tpromptChars\toutcome\tdegenerate');
  for (const r of report.rows) {
    lines.push([r.taskId, r.attemptNo, r.planChars, r.planAttempts, r.capChars, r.overCap, r.thinking, r.promptChars, r.outcome, r.degenerate].join('\t'));
  }
  return lines.join('\n');
}

module.exports = { planDegenerateReport, formatReport };

if (require.main === module) {
  const args = process.argv.slice(2);
  let lane = 'worker-p40';
  const queueDirs = [];
  for (const a of args) {
    if (a.startsWith('--lane=')) lane = a.slice('--lane='.length);
    else queueDirs.push(a);
  }
  if (queueDirs.length === 0) {
    process.stderr.write('usage: node src/plan-degenerate-report.js [--lane=worker-p40] <queueDir>...\n');
    process.exit(2);
  }
  process.stdout.write(`${formatReport(planDegenerateReport({ queueDirs, lane }))}\n`);
}
