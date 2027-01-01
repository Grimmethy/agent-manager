'use strict';

// The machines the system index lists, for the Wiki links card: name, how many folders are indexed and when. It reads only what
// the index already wrote into its state folder (system-index.md and, for the machine that has pages here, machine.md).
// Read only: no walk, no write, no timer.

const fs = require('fs');
const path = require('path');
const state = require('./state.js');
const { MACHINE_PAGE } = require('./machine-pages.js');

const LINKED = /^- \[\[machine\|(.+)\]\]$/;
const NOT_INDEXED = /^- (.+?) -- not indexed yet since /;

// This machine's folder count and the time its pages were written; nulls when the machine page cannot be read.
function machinePage(dir) {
  try {
    const file = path.join(dir, MACHINE_PAGE);
    const count = /^Folders: (\d+)\./m.exec(fs.readFileSync(file, 'utf8'));
    return { folders: count ? Number(count[1]) : null, indexedAt: fs.statSync(file).mtime.toISOString() };
  } catch {
    return { folders: null, indexedAt: null };
  }
}

// -> { state: 'known', rows: [{ name, indexed, folders, indexedAt }] } | { state: 'none' } | { state: 'unknown', reason }
function machineCard(env = process.env) {
  const dir = state.stateDir(env);
  let text;
  try {
    text = fs.readFileSync(path.join(dir, 'system-index.md'), 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? { state: 'none' } : { state: 'unknown', reason: `the system index cannot be read: ${e.code || e.message}` };
  }
  const lines = text.split('\n');
  const start = lines.indexOf('## Machines');
  if (start < 0) return { state: 'none' };
  const rows = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('## ')) break;
    const linked = LINKED.exec(line);
    const missing = linked ? null : NOT_INDEXED.exec(line);
    if (linked) rows.push({ name: linked[1], indexed: true, ...machinePage(dir) });
    else if (missing) rows.push({ name: missing[1], indexed: false, folders: null, indexedAt: null });
  }
  return rows.length ? { state: 'known', rows } : { state: 'none' };
}

module.exports = { machineCard };
