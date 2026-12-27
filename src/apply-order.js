'use strict';
// Critical-first apply order (FF-19). Pure stable partition: critical files first, then the rest, each group keeping its
// filename order. With no critical items the order is exactly the input order.
//
// CLI: node src/apply-order.js --order <file...>  -> prints one path per line in the new order.
// The critical list comes from src/critical-state.js (readCriticalList / isCritical); nothing is duplicated here.
// On any failure the input order is kept and the reason is written to stderr; the caller still applies every file.

const fs = require('fs');
const cs = require('./critical-state.js');

// files: array of paths. isCriticalFile(path) -> boolean. -> { order, reason }
function orderCriticalFirst(files, isCriticalFile) {
  const flags = [];
  try {
    for (const f of files) flags.push(!!isCriticalFile(f));
  } catch (e) {
    return { order: files.slice(), reason: `apply-order: ${e.message}` };
  }
  const critical = files.filter((_, i) => flags[i]);
  const rest = files.filter((_, i) => !flags[i]);
  return { order: [...critical, ...rest], reason: null };
}

// Reads the critical list once; the returned checker says whether one record file is covered by it.
// An unreadable record is treated as not critical (it keeps its place in the rest group).
function criticalFileChecker(pipelineDir) {
  const list = cs.readCriticalList(pipelineDir);
  return (file) => {
    if (!list.length) return false;
    let task;
    try { task = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return false; }
    return !!cs.isCritical(task, list, { pipelineDir });
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] !== '--order') {
    process.stderr.write('usage: node src/apply-order.js --order <file...>\n');
    process.exit(2);
  }
  const files = args.slice(1);
  const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR || process.env.AGENT_MANAGER_REPO_ROOT || '';
  let result;
  try {
    result = orderCriticalFirst(files, criticalFileChecker(pipelineDir));
  } catch (e) {
    result = { order: files.slice(), reason: `apply-order: ${e.message}` };
  }
  if (result.reason) process.stderr.write(`[apply-order] ${result.reason}: keeping filename order\n`);
  process.stdout.write(result.order.map((f) => `${f}\n`).join(''));
}

module.exports = { orderCriticalFirst, criticalFileChecker };
