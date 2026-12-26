'use strict';

// Move a reviewed item out of queue/review/ (scripts/review-runner.sh). The old `mv -n` refused to overwrite an existing destination and left the item in review/,
// so the next tick reviewed it again forever (2026-12-01: a cloud lane re-reviewed one item ~457 times while its blocked/ copy existed).
//
// moveReviewedItem({ file, destDir, quarantineDir, now, fsImpl }):
//   - destDir/<basename> absent: rename the file there -> { moved: true, clash: false, dest }.
//   - destDir/<basename> present: never overwrite it and never leave the file in review/. The file is renamed to
//     quarantineDir/<basename without .json>.<now ms>.json, and one history entry { stage: "review-move-clash", at, detail }
//     naming both paths is appended to the EXISTING dest record -> { moved: true, clash: true, dest, quarantined }.
//   - Nothing is ever deleted.
//
// CLI: node src/review-move.js <file> <destDir> [quarantineDir]   prints the result as JSON. quarantineDir defaults to <queue dir>/review-clash,
// where <queue dir> is the parent of the review/ folder that holds <file>; no scanner reads that folder.

const fs = require('fs');
const path = require('path');

function moveReviewedItem({ file, destDir, quarantineDir, now = Date.now(), fsImpl = fs } = {}) {
  const base = path.basename(file);
  const dest = path.join(destDir, base);
  fsImpl.mkdirSync(destDir, { recursive: true });
  if (!fsImpl.existsSync(dest)) {
    fsImpl.renameSync(file, dest);
    return { moved: true, clash: false, dest };
  }
  const qDir = quarantineDir || path.join(path.dirname(path.dirname(file)), 'review-clash');
  fsImpl.mkdirSync(qDir, { recursive: true });
  const quarantined = path.join(qDir, `${base.replace(/\.json$/, '')}.${now}.json`);
  fsImpl.renameSync(file, quarantined);
  const detail = `review item ${file} was not moved to ${dest}: ${dest} already exists (never overwritten); the review item was quarantined to ${quarantined} and is not reviewed again`;
  let historyRecorded = false;
  try {
    const o = JSON.parse(fsImpl.readFileSync(dest, 'utf8'));
    o.history = Array.isArray(o.history) ? o.history : [];
    o.history.push({ stage: 'review-move-clash', at: new Date(now).toISOString(), detail });
    fsImpl.writeFileSync(dest, JSON.stringify(o, null, 2));
    historyRecorded = true;
  } catch (e) {
    historyRecorded = false;
  }
  return { moved: true, clash: true, dest, quarantined, historyRecorded };
}

module.exports = { moveReviewedItem };

if (require.main === module) {
  const [file, destDir, quarantineDir] = process.argv.slice(2);
  if (!file || !destDir) {
    process.stderr.write('usage: node src/review-move.js <file> <destDir> [quarantineDir]\n');
    process.exit(2);
  }
  const result = moveReviewedItem({ file, destDir, quarantineDir });
  process.stdout.write(JSON.stringify(result) + '\n');
}
