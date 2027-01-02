'use strict';

// undeliverable-log.js -- an append-only store of notices that this node could not deliver to the primary.
//
// Format: one JSON object per line in <pipelineDir>/queue/undeliverable.jsonl -- { taskId, draftSha, kind, nodeId, reason, at }.
// Deduplicated on taskId plus draftSha: a notice already on file is not written again.
//
// Unlike branch-removal-ledger.js, errors are NOT swallowed here. appendNotice throws on a write failure so the caller can answer
// an error, and readNotices throws when the file cannot be read or holds a corrupt line, so the undeliverable card can say so.
// Nothing is deleted or rewritten.

const fs = require('fs');
const path = require('path');

const FILE = 'undeliverable.jsonl';
const FIELDS = ['taskId', 'draftSha', 'kind', 'nodeId', 'reason', 'at'];

const noticePath = (pipelineDir) => path.join(pipelineDir, 'queue', FILE);

// Every stored row, oldest first. A missing file is an empty store. Any other read failure, or a corrupt line, throws.
function readNotices(pipelineDir) {
  let text;
  try {
    text = fs.readFileSync(noticePath(pipelineDir), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const rows = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let row;
    try {
      row = JSON.parse(line);
    } catch (err) {
      throw new Error(`corrupt line ${i + 1} in ${FILE}: ${err.message}`);
    }
    rows.push(row);
  });
  return rows;
}

// Returns 'added' when the notice was appended, 'repeat' when a row with the same taskId and draftSha already exists (nothing written).
// Throws when the store cannot be read or written.
function appendNotice(pipelineDir, notice) {
  const keyOf = (r) => `${r.taskId}\u0000${r.draftSha}`;
  const want = keyOf(notice);
  const rows = readNotices(pipelineDir);
  if (rows.some((r) => keyOf(r) === want)) return 'repeat';

  const row = {};
  for (const f of FIELDS) {
    row[f] = f === 'at' ? (notice.at || new Date().toISOString()) : notice[f];
  }
  fs.mkdirSync(path.dirname(noticePath(pipelineDir)), { recursive: true });
  fs.appendFileSync(noticePath(pipelineDir), `${JSON.stringify(row)}\n`);
  return 'added';
}

module.exports = { appendNotice, readNotices, FILE, noticePath };
