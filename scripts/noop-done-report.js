#!/usr/bin/env node
'use strict';

// One-off, read-only report (task adhoc-noop-done-records-...-1794873855090, WANTED 3): every record in
// <pipelineDir>/queue/done/ that is a silent noop (src/silent-noop.js: an adhoc draft closed as 'no diff',
// nothing built) and the open tasks (adhoc/, pending/, needs-clarification/, blocked/) that name it in dependsOn,
// so the owner can re-queue the unbuilt work. Changes nothing.
// A done record stamped with builtElsewhere.commit names the commit that built it, so it is resolved and is
// excluded here by the same isSilentNoop predicate the release gate uses (no second check in this report).
//
//   node scripts/noop-done-report.js <pipelineDir> [--json]

const fs = require('fs');
const path = require('path');
const { isSilentNoop } = require('../src/silent-noop.js');

const OPEN_STATES = ['adhoc', 'pending', 'needs-clarification', 'blocked'];

function readJsonDir(dir) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const name of names) {
    try { out.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))); } catch { /* unreadable: skip */ }
  }
  return out;
}

function silentNoopReport(pipelineDir) {
  const silent = readJsonDir(path.join(pipelineDir, 'queue', 'done')).filter(isSilentNoop);
  const dependents = new Map();
  for (const state of OPEN_STATES) {
    for (const rec of readJsonDir(path.join(pipelineDir, 'queue', state))) {
      for (const dep of Array.isArray(rec.dependsOn) ? rec.dependsOn : []) {
        if (!dependents.has(dep)) dependents.set(dep, []);
        dependents.get(dep).push({ id: rec.id, state });
      }
    }
  }
  return silent.map((rec) => ({
    id: rec.id,
    title: rec.title || '',
    adhocResolution: rec.adhocResolution == null ? null : rec.adhocResolution,
    waitingDependents: dependents.get(rec.id) || [],
  }));
}

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) { console.error('usage: node scripts/noop-done-report.js <pipelineDir> [--json]'); process.exit(2); }
  const rows = silentNoopReport(dir);
  if (process.argv.includes('--json')) { console.log(JSON.stringify(rows, null, 2)); process.exit(0); }
  const waiting = rows.filter((r) => r.waitingDependents.length);
  console.log(`silent noops in done/: ${rows.length}; with open dependents: ${waiting.length}`);
  for (const r of waiting) console.log(`- ${r.id} (${r.adhocResolution}) <- ${r.waitingDependents.map((d) => `${d.id} [${d.state}]`).join(', ')}`);
}

module.exports = { silentNoopReport };
