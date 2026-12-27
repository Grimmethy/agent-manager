#!/usr/bin/env node
'use strict';

// Record claim for an approved task being applied into queue/done. Usage: node scripts/apply-claim.js <sourcePath> <donePath>
// The claim is placeNoClobber(source, done): a hard link that fails with EEXIST when queue/done already holds that id, then the
// source is unlinked. Two applies of the same record therefore collapse into one copy in done/. The loser moves nothing.
// It takes the record by its source path (not by a lookup of the id), so a record under another name (e.g. zz.task.json) still claims.
//
// Exit codes: 0 claimed; 3 already-claimed (another apply won, nothing moved); 4 source gone; 2 bad arguments; 1 any other error.

const path = require('path');
const { placeNoClobber } = require('../src/queue-owner.js');

function run(argv) {
  const src = argv[2];
  const dst = argv[3];
  if (!src || !dst) {
    process.stderr.write('apply-claim: usage: apply-claim.js <sourcePath> <donePath>\n');
    return 2;
  }
  if (path.basename(path.dirname(path.resolve(dst))) !== 'done') {
    process.stderr.write(`apply-claim: destination must be a queue/done record: ${dst}\n`);
    return 2;
  }
  try {
    placeNoClobber(src, dst);
    process.stdout.write(JSON.stringify({ claimed: true, dst }) + '\n');
    return 0;
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      process.stdout.write(JSON.stringify({ claimed: false, reason: 'already-claimed', dst }) + '\n');
      return 3;
    }
    if (e && e.code === 'ENOENT') {
      process.stdout.write(JSON.stringify({ claimed: false, reason: 'source-gone', src }) + '\n');
      return 4;
    }
    process.stderr.write(`apply-claim: ${e && e.message ? e.message : String(e)}\n`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = run(process.argv);
}

module.exports = { run };
