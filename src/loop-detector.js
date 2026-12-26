'use strict';

// Loop detector: refuses to reprocess a queue item whose record is unchanged since its last
// recorded outcome. Reuses fingerprint() from queue-owner (no second hash implementation).
// Notices go to <pipelineDir>/queue/loop-notices.jsonl, one line per unchanged sequence
// (keyed by taskId + fingerprint + outcome), so repeated checks do not repeat the notice.

const fs = require('fs');
const path = require('path');
const { find, fingerprint } = require('./queue-owner');

function defaultPipelineDir() {
  return process.env.AGENT_MANAGER_PIPELINE_DIR || process.cwd();
}

function noticesFile(pipelineDir) {
  return path.join(pipelineDir, 'queue', 'loop-notices.jsonl');
}

function readNotices(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

// Appends one 'noticed' line unless this same unchanged sequence was already noticed.
function noticeOnce(taskId, fp, outcome, pipelineDir) {
  const file = noticesFile(pipelineDir);
  const already = readNotices(file).some(
    (n) => n.taskId === taskId && n.fingerprint === fp && n.outcome === outcome,
  );
  if (already) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = {
    type: 'noticed',
    taskId,
    fingerprint: fp,
    outcome,
    reason: 'unchanged since last result',
    at: new Date().toISOString(),
  };
  fs.appendFileSync(file, JSON.stringify(line) + '\n');
  return true;
}

// Returns { skip: true, reason } when the record's fingerprint and lastOutcome.outcome both
// match the stored values; otherwise { skip: false }. A changed record (edit, requeue, merge-fix)
// has a new fingerprint and so is not skipped.
function checkBeforeProcess(taskId, expectedOutcome, opts = {}) {
  const pipelineDir = opts.pipelineDir || defaultPipelineDir();
  const loc = find(taskId, { pipelineDir });
  if (!loc) return { skip: false };
  const fp = fingerprint(loc.data);
  const last = loc.data.lastOutcome;
  if (last && last.fingerprint === fp && last.outcome === expectedOutcome) {
    noticeOnce(taskId, fp, expectedOutcome, pipelineDir);
    return { skip: true, reason: 'unchanged since last result' };
  }
  return { skip: false };
}

module.exports = { checkBeforeProcess };

// CLI: node src/loop-detector.js <id> <outcome>
// exit 3 = skip (unchanged), exit 0 = proceed, exit 2 = usage or read error.
if (require.main === module) {
  const [id, outcome] = process.argv.slice(2);
  if (!id || outcome === undefined) {
    console.error('usage: node src/loop-detector.js <id> <outcome>');
    process.exit(2);
  }
  try {
    const result = checkBeforeProcess(id, outcome);
    process.exit(result.skip ? 3 : 0);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
}
