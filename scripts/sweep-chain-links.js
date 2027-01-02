'use strict';

// Lists the dependsOn links sweepChainLinks would add to waiting chain steps (step N of M, N > 1).
// Usage: node scripts/sweep-chain-links.js <pipelineDir> [--apply]
// Default is a dry run: nothing is written. One stdout line per link; diagnostics go to stderr.
// --apply writes each link through queue-owner.update().

const fs = require('fs');
const path = require('path');
const { sweepChainLinks } = require('../src/sweep-chain-links.js');
const { QUEUE_STATES } = require('../src/task-anywhere.js');
const { update } = require('../src/queue-owner.js');

const USAGE = 'usage: node scripts/sweep-chain-links.js <pipelineDir> [--apply]\n';

// Reads every record in the waiting queue folders. Each file is read in its own try/catch:
// an unreadable file's path goes to stderr and is counted, and the scan continues.
// 'done' is skipped because a finished record is not waiting.
function listWaitingRecords(pipelineDir, stderr) {
  const records = [];
  let unreadable = 0;
  for (const state of QUEUE_STATES) {
    if (state === 'done') continue;
    const dir = path.join(pipelineDir, 'queue', state);
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue; // folder absent: nothing waiting there
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(dir, name);
      try {
        records.push(JSON.parse(fs.readFileSync(file, 'utf8')));
      } catch (err) {
        unreadable++;
        stderr.write(`unreadable record: ${file} (${err.message})\n`);
      }
    }
  }
  return { records, unreadable };
}

function main(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  const apply = argv.includes('--apply');
  const positional = argv.filter((a) => !a.startsWith('--'));
  if (positional.length < 1) {
    io.stderr.write(USAGE);
    return 2;
  }
  const pipelineDir = path.resolve(positional[0]);
  const { records, unreadable } = listWaitingRecords(pipelineDir, io.stderr);
  const store = {
    listWaiting: () => records,
    // Dry run: report success without touching the file. Apply: real queue-owner write.
    update: apply ? (id, patch) => update(id, patch, { pipelineDir }) : () => ({ updated: true }),
  };
  const log = (type, entry) => io.stderr.write(`${type} ${JSON.stringify(entry)}\n`);
  const changes = sweepChainLinks(store, log);
  const verb = apply ? 'now waits for' : 'would wait for';
  for (const c of changes) io.stdout.write(`${c.id} ${verb} ${c.sibling}\n`);
  io.stderr.write(`unreadable records: ${unreadable}\n`);
  return 0;
}

module.exports = { main, listWaitingRecords };

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`sweep-chain-links: ${err.message}\n`);
    process.exitCode = 1;
  }
}
