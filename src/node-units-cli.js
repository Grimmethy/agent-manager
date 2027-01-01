'use strict';

// Install and diff CLI for the node systemd units. Renders systemd/user/ with a values file and compares the result with a destination directory.
//
// run(argv) returns { text, code }: the text to print and the exit code. It never calls process.exit.
//   diff     --values <file> --dest <dir>            report only; writes nothing.
//   install  --values <file> --dest <dir>            report only (no --yes): writes nothing.
//   install  --values <file> --dest <dir> --yes      writes each rendered file. An existing file is copied to <file>.prev first.
//   --values is a JSON object of placeholder values. --dest has no default: the live ~/.config/systemd/user is never reached implicitly.
//   code   0 ok; 1 error (text is 'node-units-cli: <message>'); 2 usage.
// The values and the rendered text are never echoed except in the report lines for differing keys.

const fs = require('fs');
const path = require('path');
const { renderUnits, diffUnits } = require('./node-units.js');

const UNITS_DIR = path.join(__dirname, '..', 'systemd', 'user');
const MANIFEST = path.join(UNITS_DIR, 'MANIFEST');
const USAGE = 'usage: node src/node-units-cli.js diff --values <file> --dest <dir>\n       node src/node-units-cli.js install --values <file> --dest <dir> [--yes]';

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== 'diff' && command !== 'install') return null;
  const opts = { command, values: null, dest: null, yes: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--yes' && command === 'install') {
      opts.yes = true;
    } else if ((arg === '--values' || arg === '--dest') && i + 1 < rest.length) {
      opts[arg.slice(2)] = rest[i + 1];
      i += 1;
    } else {
      return null;
    }
  }
  if (!opts.values || !opts.dest) return null;
  return opts;
}

function loadValues(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'EACCES') throw e;
    throw new Error(`${file} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} must hold a JSON object of placeholder values`);
  }
  return parsed;
}

const show = (value) => (value === null ? '(absent)' : JSON.stringify(value));

function formatReport(report) {
  const lines = [];
  for (const e of report.entries) {
    lines.push(`differs ${e.file} ${e.key}: installed=${show(e.installed)} rendered=${show(e.rendered)}`);
  }
  for (const file of report.missing) lines.push(`missing ${file}`);
  for (const file of report.extra) lines.push(`extra ${file}`);
  return lines.length ? lines.join('\n') : 'no differences';
}

// Writes every rendered file. All existing contents are read and every .prev backup is written before the first target changes.
// If a write fails, the targets already written are restored (or removed when they were new) and the error is rethrown.
function install(rendered, dest) {
  const plan = [];
  for (const [file, text] of rendered) {
    const target = path.join(dest, file);
    let previous = null;
    try {
      previous = fs.readFileSync(target);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    plan.push({ target, text, previous });
  }
  for (const item of plan) {
    if (item.previous !== null) fs.writeFileSync(`${item.target}.prev`, item.previous);
  }
  const written = [];
  try {
    for (const item of plan) {
      fs.mkdirSync(path.dirname(item.target), { recursive: true });
      const tmp = `${item.target}.tmp-${process.pid}`;
      try {
        fs.writeFileSync(tmp, item.text);
        fs.renameSync(tmp, item.target);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      written.push(item);
    }
  } catch (e) {
    for (const item of written.reverse()) {
      try {
        if (item.previous === null) fs.rmSync(item.target, { force: true });
        else fs.writeFileSync(item.target, item.previous);
      } catch (restoreError) { /* keep restoring the rest; the original error is reported */ }
    }
    throw e;
  }
  return plan.length;
}

// MANIFEST destinations are written as ~/.config/systemd/user/<file>. The CLI installs under --dest, so the prefix is dropped.
const DEST_PREFIX = '~/.config/systemd/user/';
function relativeToUnitDir(rendered) {
  const out = new Map();
  for (const [dest, text] of rendered) {
    if (!dest.startsWith(DEST_PREFIX)) throw new Error(`manifest destination ${dest} is not under ${DEST_PREFIX}`);
    out.set(dest.slice(DEST_PREFIX.length), text);
  }
  return out;
}

function run(argv = []) {
  const opts = parseArgs(argv);
  if (!opts) return { text: USAGE, code: 2 };
  try {
    const values = loadValues(opts.values);
    const rendered = relativeToUnitDir(renderUnits(UNITS_DIR, MANIFEST, values));
    const report = diffUnits(opts.dest, rendered);
    const text = formatReport(report);
    if (opts.command === 'diff') return { text, code: 0 };
    if (!opts.yes) {
      return { text: `${text}\n(report only: nothing written; add --yes to install)`, code: 0 };
    }
    const count = install(rendered, opts.dest);
    return { text: `${text}\ninstalled ${count} file(s) into ${opts.dest}`, code: 0 };
  } catch (e) {
    return { text: `node-units-cli: ${e.message}`, code: 1 };
  }
}

if (require.main === module) {
  const { text, code } = run(process.argv.slice(2));
  (code === 0 ? process.stdout : process.stderr).write(`${text}\n`);
  process.exitCode = code;
}

module.exports = { run };
