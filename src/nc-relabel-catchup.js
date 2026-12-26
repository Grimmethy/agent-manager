'use strict';

// One-pass relabel of needs-clarification records that were parked with the legacy
// 'design-decision' reason after 2026-11-28. The three exhaustion sites (reject-retry-check,
// apply-retry-check) started writing the truthful reason at commit 2c69e4979, but records
// already parked before that cut-over still carry 'design-decision'. This CLI re-reads the
// openQuestions text and sets the reason to the correct exhaustion label.
//
// Usage:
//   node src/nc-relabel-catchup.js --pipeline-dir <dir>          # dry-run (default)
//   node src/nc-relabel-catchup.js --apply --pipeline-dir <dir>  # write
//
// Changes ONLY the needsClarification.reason field, appends one history event, and writes
// atomically (temp file + rename). A record that does not parse is skipped and counted.
// No sweep, no timer: the operator runs it once.

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('./atomic-write.js');
const { DESIGN_DECISION, EXHAUSTION_REASONS } = require('./nc-reasons.js');

const NEEDS_CLARIFICATION_DIR = 'queue/needs-clarification';

// Classify an openQuestions text into one of the exhaustion labels, or null.
// Order matters: longer/more-specific prefixes first.
function classifyOpenQuestions(text) {
  if (!text || typeof text !== 'string') return null;
  if (text.startsWith('The decompose plan was rejected by review')) {
    return 'decompose-plan-rejected';
  }
  if (text.startsWith('An apply failure survived')) {
    return 'apply-failed';
  }
  if (text.startsWith('The automated handler could not get') ||
      text.startsWith('The automated handler could not render')) {
    return 'review-exhausted';
  }
  return null;
}

// Read all .json files from the needs-clarification directory.
// Returns { files: [{path, data}], parseErrors: number }
function readRecords(pipelineDir) {
  const queueDir = path.join(pipelineDir, NEEDS_CLARIFICATION_DIR);
  if (!fs.existsSync(queueDir)) {
    return { files: [], parseErrors: 0 };
  }
  const entries = fs.readdirSync(queueDir);
  const files = [];
  let parseErrors = 0;
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const filePath = path.join(queueDir, entry);
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const data = JSON.parse(raw);
      files.push({ path: filePath, data });
    } catch {
      parseErrors += 1;
    }
  }
  return { files, parseErrors };
}

// Process records: classify and return changes.
// Returns { changes: [{path, oldReason, newReason}], unchanged: number, classified: number }
function classifyRecords(pipelineDir) {
  const { files, parseErrors } = readRecords(pipelineDir);
  const changes = [];
  let unchanged = 0;

  for (const { path: filePath, data } of files) {
    const reason = data.needsClarification && data.needsClarification.reason;
    if (reason !== DESIGN_DECISION) {
      unchanged += 1;
      continue;
    }
    const text = data.needsClarification && data.needsClarification.openQuestions;
    const newReason = classifyOpenQuestions(text);
    if (!newReason) {
      unchanged += 1;
      continue;
    }
    changes.push({ path: filePath, oldReason: DESIGN_DECISION, newReason });
  }

  return { changes, unchanged, parseErrors };
}

// Apply changes: write each file with the new reason and appended history event.
function applyChanges(changes) {
  for (const { path: filePath, newReason } of changes) {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    data.needsClarification.reason = newReason;
    data.history = data.history || [];
    data.history.push({
      stage: 'advisory',
      detail: `reason relabelled from ${DESIGN_DECISION} to ${newReason} (nc-relabel-catchup)`,
    });
    writeJsonAtomicSync(filePath, data);
  }
}

// CLI entry point
function main(argv) {
  let apply = false;
  let pipelineDir = null;

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--pipeline-dir' && i + 1 < argv.length) {
      pipelineDir = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node src/nc-relabel-catchup.js [--apply] --pipeline-dir <dir>');
      process.exit(0);
    }
  }

  if (!pipelineDir) {
    console.error('Error: --pipeline-dir is required');
    process.exit(1);
  }

  const { changes, unchanged, parseErrors } = classifyRecords(pipelineDir);

  if (apply) {
    applyChanges(changes);
  }

  // Print one line per changed record
  for (const { path: filePath, oldReason, newReason } of changes) {
    const relPath = path.relative(pipelineDir, filePath);
    console.log(`${apply ? 'RELABELED' : 'WOULD RELABEL'}: ${relPath} ${oldReason} -> ${newReason}`);
  }

  // Print summary by label
  const byLabel = {};
  for (const { newReason } of changes) {
    byLabel[newReason] = (byLabel[newReason] || 0) + 1;
  }
  console.log('');
  console.log('Summary:');
  console.log(`  Total changes: ${changes.length}`);
  console.log(`  Unchanged (not design-decision or no match): ${unchanged}`);
  console.log(`  Parse errors: ${parseErrors}`);
  for (const [label, count] of Object.entries(byLabel).sort()) {
    console.log(`  ${label}: ${count}`);
  }
}

module.exports = { classifyOpenQuestions, classifyRecords, applyChanges, main };

if (require.main === module) {
  main(process.argv);
}
