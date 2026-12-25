// CLI bridge between the Flask Failures tab and the FF-1 reader.
// Read (default): prints one JSON line {rows, resolved, grillModels} from readFailureReport({ days }) and readMarks() (FF-3 added grillModels; a reader that
// returns a plain row array, as the tests inject, gives {rows, resolved}).
// Drafting model (FF-5): --drafting-model [--from YYYY-MM-DD] [--to YYYY-MM-DD] prints {from, to, models, turnsSource, turnsError} from readDraftingReport; with --cache <file> --lock <file>
// it writes that body (or {error}) to the cache file and removes the lock, as --refresh does.
// Write (--write-mark <cause>): reads {note, fixTaskId} as JSON from stdin and records the mark.
// Exit codes: 0 ok, 2 invalid input (unknown cause or bad JSON), 1 unexpected error.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readFailureReport, readDraftingReport } = require('./failure-reader');
const { readMarks, writeMark, DEFAULT_MARKS_PATH } = require('./failures-resolved');

const DEFAULT_CACHE_PATH = path.join(os.homedir(), '.local', 'state', 'agent-manager', 'failures-cache.json');
const DEFAULT_LOCK_PATH = path.join(os.homedir(), '.local', 'state', 'agent-manager', 'failures-cache.lock');

function parseArgs(argv) {
  const args = { days: 7, writeMark: null, refresh: false, lock: null, draftingModel: false, from: '', to: '', cache: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--days') args.days = Number(argv[++i]);
    else if (argv[i] === '--write-mark') args.writeMark = argv[++i];
    else if (argv[i] === '--refresh') args.refresh = true;
    else if (argv[i] === '--lock') args.lock = argv[++i];
    else if (argv[i] === '--drafting-model') args.draftingModel = true;
    else if (argv[i] === '--from') args.from = argv[++i] || '';
    else if (argv[i] === '--to') args.to = argv[++i] || '';
    else if (argv[i] === '--cache') args.cache = argv[++i];
  }
  return args;
}

// A reader result: a row array (readFailures) or { rows, grillModels } (readFailureReport).
function report(result) {
  if (Array.isArray(result)) return { rows: result };
  return { rows: (result && result.rows) || [], grillModels: (result && result.grillModels) || [] };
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

async function runDrafting(args, { readDrafting, clock }) {
  const computedAt = new Date((clock || Date.now)()).toISOString();
  const lockPath = args.cache ? (args.lock || null) : null;
  if (lockPath) fs.writeFileSync(lockPath, '');
  let result;
  let body;
  try {
    body = { computedAt, ...(await readDrafting({ from: args.from, to: args.to })) };
    result = { exitCode: 0, stdout: JSON.stringify(body) };
  } catch (e) {
    body = { computedAt, error: e.message };
    result = { exitCode: /^invalid |is after to/.test(e.message) ? 2 : 1, stdout: JSON.stringify({ error: e.message }) };
  }
  if (args.cache) {
    try {
      fs.mkdirSync(path.dirname(args.cache), { recursive: true });
      const tmpPath = args.cache + '.tmp.' + process.pid;
      fs.writeFileSync(tmpPath, JSON.stringify(body));
      fs.renameSync(tmpPath, args.cache);
    } catch (e) { result = { exitCode: 1, stdout: JSON.stringify({ error: e.message }) }; }
    if (lockPath) { try { fs.unlinkSync(lockPath); } catch {} }
  }
  return result;
}

async function run(argv, { readFailures: read = readFailureReport, marksPath = DEFAULT_MARKS_PATH, readInput = readStdin, cachePath, clock, readDrafting = readDraftingReport } = {}) {
  const args = parseArgs(argv);
  if (args.draftingModel) return runDrafting(args, { readDrafting, clock });
  if (args.writeMark !== null && args.writeMark !== undefined) {
    let body;
    try { body = JSON.parse((await readInput()) || 'null') || {}; } catch { return { exitCode: 2, stdout: JSON.stringify({ error: 'stdin must be a JSON object' }) }; }
    try { writeMark(marksPath, args.writeMark, body); } catch (e) { return { exitCode: 2, stdout: JSON.stringify({ error: e.message }) }; }
    return { exitCode: 0, stdout: JSON.stringify({ ok: true }) };
  }
  if (args.refresh) {
    const now = (clock || Date.now)();
    const computedAt = new Date(now).toISOString();
    const lockPath = args.lock || DEFAULT_LOCK_PATH;
    const finalCachePath = cachePath || DEFAULT_CACHE_PATH;
    fs.writeFileSync(lockPath, '');
    let result;
    try {
      const days = Number.isFinite(args.days) && args.days > 0 ? args.days : 7;
      const payload = { computedAt, ...report(await read({ days })), resolved: readMarks(marksPath) };
      const dir = path.dirname(finalCachePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmpPath = finalCachePath + '.tmp.' + process.pid;
      fs.writeFileSync(tmpPath, JSON.stringify(payload));
      fs.renameSync(tmpPath, finalCachePath);
      result = { exitCode: 0, stdout: JSON.stringify({ status: 'ok' }) };
    } catch (e) {
      result = { exitCode: 1, stdout: JSON.stringify({ status: 'error', message: e.message }) };
    } finally {
      try { fs.unlinkSync(lockPath); } catch {}
    }
    return result;
  }
  const days = Number.isFinite(args.days) && args.days > 0 ? args.days : 7;
  const { rows, grillModels } = report(await read({ days }));
  const out = { rows, resolved: readMarks(marksPath) };
  if (grillModels) out.grillModels = grillModels;
  return { exitCode: 0, stdout: JSON.stringify(out) };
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
