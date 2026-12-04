// CLI bridge between the Flask Failures tab and the FF-1 reader.
// Read (default): prints one JSON line {rows, resolved} from readFailures({ days }) and readMarks().
// Write (--write-mark <cause>): reads {note, fixTaskId} as JSON from stdin and records the mark.
// Exit codes: 0 ok, 2 invalid input (unknown cause or bad JSON), 1 unexpected error.
'use strict';
const { readFailures } = require('./failure-reader');
const { readMarks, writeMark, DEFAULT_MARKS_PATH } = require('./failures-resolved');

function parseArgs(argv) {
  const args = { days: 7, writeMark: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--days') args.days = Number(argv[++i]);
    else if (argv[i] === '--write-mark') args.writeMark = argv[++i];
  }
  return args;
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

async function run(argv, { readFailures: read = readFailures, marksPath = DEFAULT_MARKS_PATH, readInput = readStdin } = {}) {
  const args = parseArgs(argv);
  if (args.writeMark !== null && args.writeMark !== undefined) {
    let body;
    try { body = JSON.parse((await readInput()) || 'null') || {}; } catch { return { exitCode: 2, stdout: JSON.stringify({ error: 'stdin must be a JSON object' }) }; }
    try { writeMark(marksPath, args.writeMark, body); } catch (e) { return { exitCode: 2, stdout: JSON.stringify({ error: e.message }) }; }
    return { exitCode: 0, stdout: JSON.stringify({ ok: true }) };
  }
  const days = Number.isFinite(args.days) && args.days > 0 ? args.days : 7;
  const rows = await read({ days });
  return { exitCode: 0, stdout: JSON.stringify({ rows, resolved: readMarks(marksPath) }) };
}

async function main() {
  const { exitCode, stdout } = await run(process.argv.slice(2));
  process.stdout.write(stdout + '\n');
  process.exitCode = exitCode;
}

if (require.main === module) {
  main().catch((e) => {
    process.stdout.write(JSON.stringify({ error: e.message }) + '\n');
    process.exitCode = 1;
  });
}

module.exports = { run, parseArgs };
