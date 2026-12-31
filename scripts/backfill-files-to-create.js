'use strict';

// One-shot backfill: set promptContext.filesToCreate on the three stalled decomposition sub-tasks
// (HUB0001-01, HUB0205-02, HUB0379-01) so the staleness check stops blocking their cited new files.
// Dry-run by default. --apply writes, and only through src/queue-owner.js update(), which resolves the
// record's current folder itself and writes only if the record is still there.
// Usage: node scripts/backfill-files-to-create.js --pipeline-dir <dir> [--apply] [--ids id1,id2]

const path = require('path');
const defaultOwner = require('../src/queue-owner.js');
const { createIntentFiles } = require('../src/decompose-premise-check.js');

const DEFAULT_IDS = [
  'HUB0001-01-implement-pure-carry-piece-core',
  'HUB0205-02-refactor-src-chat-card-js-brokerurl-through-the-helper',
  'HUB0379-01-add-pure-infra-outage-helpers-module',
];

function parseArgs(argv) {
  const out = { apply: false, pipelineDir: null, ids: DEFAULT_IDS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--pipeline-dir') out.pipelineDir = argv[++i];
    else if (a === '--ids') out.ids = String(argv[++i] || '').split(',').filter(Boolean);
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

// Returns { ok, lines }. ok is false when any record is missing or any write did not happen.
function run(argv, owner = defaultOwner, log = console.log) {
  const opts = parseArgs(argv);
  if (!opts.pipelineDir) throw new Error('--pipeline-dir is required');
  const pipelineDir = path.resolve(opts.pipelineDir);
  const lines = [];
  let ok = true;
  for (const id of opts.ids) {
    const loc = owner.find(id, { pipelineDir });
    if (!loc) {
      lines.push(`${id}: not found in any queue folder -- not written`);
      ok = false;
      continue;
    }
    const pc = loc.data.promptContext || {};
    const filesToCreate = createIntentFiles(pc.rawText);
    if (!opts.apply) {
      lines.push(`${id}: dry-run (state ${loc.state}) would set filesToCreate = ${JSON.stringify(filesToCreate)}`);
      continue;
    }
    const res = owner.update(id, { promptContext: { ...pc, filesToCreate } }, { pipelineDir });
    if (res && res.updated) {
      lines.push(`${id}: written (state ${res.state}) filesToCreate = ${JSON.stringify(filesToCreate)}`);
    } else {
      lines.push(`${id}: not written (reason ${res ? res.reason : 'no result'})`);
      ok = false;
    }
  }
  for (const l of lines) log(l);
  return { ok, lines };
}

module.exports = { run, parseArgs, DEFAULT_IDS };

if (require.main === module) {
  let result;
  try {
    result = run(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  process.exit(result.ok ? 0 : 1);
}
