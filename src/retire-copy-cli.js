#!/usr/bin/env node
'use strict';
// CLI bridge: lets the Python archive route call retireCopy (src/queue-reconcile.js) through a subprocess.
// Usage: node src/retire-copy-cli.js --pipeline-dir <dir> --id <taskId> --state <state> [--lane <lane>]
// Prints one JSON line on stdout: { action, reason, archivePath }. Exit 0 on a clean answer (retired or refused),
// exit 1 with a message on stderr for bad arguments or an unexpected throw.

const { retireCopy } = require('./queue-reconcile');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key || !key.startsWith('--') || value === undefined) {
      throw new Error(`bad argument near '${key}'`);
    }
    out[key.slice(2)] = value;
  }
  return out;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`retire-copy-cli: ${e.message}\n`);
    process.exit(1);
  }
  if (!args['pipeline-dir'] || !args.id || !args.state) {
    process.stderr.write('retire-copy-cli: --pipeline-dir, --id and --state are required\n');
    process.exit(1);
  }
  try {
    const result = retireCopy(args['pipeline-dir'], args.id, { state: args.state, lane: args.lane || null }, {});
    process.stdout.write(JSON.stringify({
      action: result.action,
      reason: result.reason || null,
      archivePath: result.archivePath || null,
    }) + '\n');
    process.exit(0);
  } catch (e) {
    process.stderr.write(`retire-copy-cli: ${e && e.message ? e.message : e}\n`);
    process.exit(1);
  }
}

main();
