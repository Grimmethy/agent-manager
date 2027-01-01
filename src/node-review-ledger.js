'use strict';

// Node review ledger: stores each node review keyed by (taskId, diffSha), and when the
// primary verdict for the same key arrives, appends one JSONL line recording both.
// reportAgreement() tallies the ledger for a person to read. Records verdicts only;
// nothing here gates or merges anything.
//
// Writes are best-effort: a failure is logged to stderr and returns false, never thrown.

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const NODE_REVIEWS_DIR = 'node-reviews';
const LEDGER_FILENAME = 'ledger.jsonl';

function reviewsDir(pipelineDir) {
  return path.join(pipelineDir, NODE_REVIEWS_DIR);
}

function reviewFile(pipelineDir, taskId, diffSha) {
  return path.join(reviewsDir(pipelineDir), `${taskId}.${diffSha}.json`);
}

function ledgerFile(pipelineDir) {
  return path.join(reviewsDir(pipelineDir), LEDGER_FILENAME);
}

// Writes <pipelineDir>/node-reviews/<taskId>.<diffSha>.json. diffSha comes from nodeReview.diffSha.
function storeNodeReview(pipelineDir, taskId, nodeReview) {
  try {
    const diffSha = nodeReview && nodeReview.diffSha;
    if (!pipelineDir || !taskId || !diffSha) {
      console.error('node-review-ledger: storeNodeReview needs pipelineDir, taskId and nodeReview.diffSha');
      return false;
    }
    fs.mkdirSync(reviewsDir(pipelineDir), { recursive: true });
    fs.writeFileSync(reviewFile(pipelineDir, taskId, diffSha), `${JSON.stringify(nodeReview)}\n`);
    return true;
  } catch (err) {
    console.error(`node-review-ledger: storeNodeReview failed for ${taskId}: ${err && err.message}`);
    return false;
  }
}

// Reads only the exact file for (taskId, diffSha). Returns the parsed record or null.
function findNodeReview(pipelineDir, taskId, diffSha) {
  try {
    return JSON.parse(fs.readFileSync(reviewFile(pipelineDir, taskId, diffSha), 'utf8'));
  } catch {
    return null;
  }
}

function readLedgerLines(ledgerPath) {
  if (!fs.existsSync(ledgerPath)) return [];
  return fs.readFileSync(ledgerPath, 'utf8').split('\n').filter((l) => l.trim() !== '');
}

// Appends one JSONL line when both the stored node review and the primary verdict exist,
// deduped on (taskId, diffSha). Returns true only if a line was appended.
function onPrimaryVerdict(pipelineDir, taskId, diffSha, verdict, reasons) {
  try {
    if (!pipelineDir || !taskId || !diffSha) return false;
    const node = findNodeReview(pipelineDir, taskId, diffSha);
    if (!node) return false;

    const ledgerPath = ledgerFile(pipelineDir);
    for (const line of readLedgerLines(ledgerPath)) {
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec && rec.taskId === taskId && rec.diffSha === diffSha) return false;
    }

    fs.mkdirSync(reviewsDir(pipelineDir), { recursive: true });
    const record = {
      at: new Date().toISOString(),
      taskId,
      diffSha,
      nodeVerdict: node.verdict,
      primaryVerdict: verdict,
      reasons: reasons === undefined ? null : reasons,
    };
    fs.appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`);
    return true;
  } catch (err) {
    console.error(`node-review-ledger: onPrimaryVerdict failed for ${taskId}: ${err && err.message}`);
    return false;
  }
}

// The primary's own verdict on a reviewed task (src/review-task.js main). Shadow only: it appends a comparison line when a node review of the
// same diff is stored, and changes nothing else. 'needs-work' and 'blocked' both count as rejected.
function recordPrimaryVerdict(pipelineDir, task, result) {
  if (!task || !result || !result.succeeded || typeof task.rawDiff !== 'string') return false;
  const diffSha = crypto.createHash('sha256').update(task.rawDiff).digest('hex');
  const verdict = result.verdict === 'approved' ? 'approved' : 'rejected';
  return onPrimaryVerdict(pipelineDir, task.id, diffSha, verdict, result.reasons || result.blockedReason || null);
}

// Tallies the ledger. Corrupt lines (unparseable, or missing either verdict) are skipped and counted.
// Shares and agreement are null when there are no valid lines.
function reportAgreement(ledgerPath) {
  let valid = 0;
  let corrupt = 0;
  let nodeApprovedPrimaryRejected = 0;
  let nodeRejectedPrimaryApproved = 0;
  let agreeing = 0;

  for (const line of readLedgerLines(ledgerPath)) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      corrupt++;
      continue;
    }
    if (!rec || typeof rec.nodeVerdict !== 'string' || typeof rec.primaryVerdict !== 'string') {
      corrupt++;
      continue;
    }
    valid++;
    if (rec.nodeVerdict === rec.primaryVerdict) agreeing++;
    if (rec.nodeVerdict === 'approved' && rec.primaryVerdict === 'rejected') nodeApprovedPrimaryRejected++;
    if (rec.nodeVerdict === 'rejected' && rec.primaryVerdict === 'approved') nodeRejectedPrimaryApproved++;
  }

  const share = (n) => (valid === 0 ? null : n / valid);
  return {
    valid,
    corrupt,
    nodeApprovedPrimaryRejected: { count: nodeApprovedPrimaryRejected, share: share(nodeApprovedPrimaryRejected) },
    nodeRejectedPrimaryApproved: { count: nodeRejectedPrimaryApproved },
    overallAgreement: share(agreeing),
  };
}

function formatPct(fraction) {
  return fraction === null ? 'n/a' : `${(fraction * 100).toFixed(1)}%`;
}

module.exports = { storeNodeReview, findNodeReview, onPrimaryVerdict, recordPrimaryVerdict, reportAgreement };

if (require.main === module) {
  const ledgerPath = process.argv[2];
  if (!ledgerPath) {
    console.error('usage: node src/node-review-ledger.js <path/to/ledger.jsonl>');
    process.exit(1);
  }
  const r = reportAgreement(ledgerPath);
  console.log(`node approved, primary rejected: ${r.nodeApprovedPrimaryRejected.count} (${formatPct(r.nodeApprovedPrimaryRejected.share)})`);
  console.log(`node rejected, primary approved: ${r.nodeRejectedPrimaryApproved.count}`);
  console.log(`overall agreement: ${formatPct(r.overallAgreement)}`);
}
