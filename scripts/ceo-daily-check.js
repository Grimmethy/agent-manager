'use strict';

// Daily check for the CEO program owner (FF-2). The daily scheduler calls this once per run: no timer, no loop, no model call.
// For each open concern with checkDaily on: a note since the last ledger line means it moved; no note means it stalled.
// A stalled one files one premium CEO concern, titled with the study's name, unless a concern raised from it is already open.
// Usage: node scripts/ceo-daily-check.js [--dry-run]
// Env: AGENT_MANAGER_PIPELINE_DIR (queue root, default this checkout); AGENT_MANAGER_STATE_DIR (ledger folder, default <pipeline>/state).

const fs = require('fs');
const path = require('path');
const concerns = require('../src/concern.js');

const LEDGER_NAME = 'ceo-daily-check.ledger.jsonl';
const CLOSED = new Set(['broken', 'dropped']);
const QUEUE_DIRS = ['pending', 'concerns', 'blocked', 'done'];

const isOpen = (record) => !CLOSED.has(record.concern.state);

function defaultPipelineDir(env = process.env) {
  return env.AGENT_MANAGER_PIPELINE_DIR || path.join(__dirname, '..');
}

function defaultStateDir(pipelineDir, env = process.env) {
  return env.AGENT_MANAGER_STATE_DIR || path.join(pipelineDir, 'state');
}

// Every concern file in the queue, each read on its own. A file that will not parse comes back with an error so the run can name it.
function scan(pipelineDir) {
  const found = [];
  const visit = (dir, where) => {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (_) {
      return;
    }
    for (const name of names) {
      if (!name.startsWith('concern-') || !name.endsWith('.json')) continue;
      const file = path.join(dir, name);
      const id = name.slice(0, -'.json'.length);
      let record;
      try {
        record = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (e) {
        found.push({ id, file, where, error: e.message });
        continue;
      }
      if (concerns.isConcern(record)) found.push({ id: record.id || id, file, where, record });
    }
  };
  let lanes = [];
  try {
    lanes = fs.readdirSync(path.join(pipelineDir, 'queue', 'drafting'));
  } catch (_) {
    // no drafting folder yet
  }
  for (const lane of lanes) visit(path.join(pipelineDir, 'queue', 'drafting', lane), 'working');
  for (const dir of QUEUE_DIRS) visit(path.join(pipelineDir, 'queue', dir), dir);
  return found;
}

// The time on the last ledger line, or null when there is no ledger yet.
function lastCheckAt(ledgerFile) {
  let content;
  try {
    content = fs.readFileSync(ledgerFile, 'utf8');
  } catch (_) {
    return null;
  }
  const lines = content.split('\n').filter((line) => line.trim());
  if (lines.length === 0) return null;
  return JSON.parse(lines[lines.length - 1]).at || null;
}

function lastNote(record) {
  const notes = record.concern.log.filter((entry) => entry.action === 'note');
  return notes.length ? notes[notes.length - 1] : null;
}

// The CEO concern body: the study, its last note with the date, and the next step as that note states it.
function studyBody(study) {
  if (!study.note) return `Study: ${study.title}\nNo note has been recorded for this study.`;
  return [
    `Study: ${study.title}`,
    `Last note (${study.note.at}): ${study.note.note}`,
    `Next step, as that note states it: ${study.note.note}`,
  ].join('\n');
}

function run({
  pipelineDir = defaultPipelineDir(),
  stateDir = defaultStateDir(pipelineDir),
  dryRun = false,
  now = new Date().toISOString(),
  enqueue,
  dequeue,
} = {}) {
  const ledgerFile = path.join(stateDir, LEDGER_NAME);
  const since = lastCheckAt(ledgerFile);
  const sinceMs = since ? Date.parse(since) : null;

  const found = scan(pipelineDir);
  const unreadable = found.filter((f) => f.error).map((f) => ({ id: f.id, file: f.file, error: f.error }));
  const open = found.filter((f) => !f.error && isOpen(f.record));
  const daily = open.filter((f) => f.record.concern.checkDaily === true);
  // Studies that already have an open concern raised from them.
  const covered = new Set(open.map((f) => f.record.raisedFrom).filter(Boolean));

  let moved = 0;
  const stalled = [];
  for (const f of daily) {
    const note = lastNote(f.record);
    const newer = note && (sinceMs === null || Date.parse(note.at) > sinceMs);
    if (newer) moved += 1;
    else stalled.push({ id: f.id, title: f.record.title, note });
  }

  const filed = [];
  const wouldFile = [];
  const errors = [];
  for (const study of stalled) {
    if (covered.has(study.id)) continue;
    covered.add(study.id);
    if (dryRun) {
      wouldFile.push({ study: study.id, title: study.title });
      continue;
    }
    try {
      const ceo = concerns.file(
        pipelineDir,
        { title: study.title, body: studyBody(study), premium: true, by: study.id },
        { enqueue, dequeue },
      );
      filed.push({ id: ceo.id, study: study.id });
    } catch (e) {
      // Nothing was recorded for this study, so the next daily run tries again.
      errors.push({ study: study.id, error: e.message });
    }
  }

  if (!dryRun) {
    fs.mkdirSync(stateDir, { recursive: true });
    const line = { at: now, checked: daily.length, moved, stalled: stalled.length };
    fs.appendFileSync(ledgerFile, `${JSON.stringify(line)}\n`);
  }

  return {
    dryRun,
    checked: daily.length,
    moved,
    stalled: stalled.length,
    stalledIds: stalled.map((s) => s.id),
    filed,
    wouldFile,
    errors,
    unreadable,
  };
}

if (require.main === module) {
  const result = run({ dryRun: process.argv.includes('--dry-run') });
  console.log(`${result.dryRun ? 'dry run: ' : ''}checked ${result.checked}, moved ${result.moved}, stalled ${result.stalled}`);
  for (const id of result.stalledIds) console.log(`stalled: ${id}`);
  for (const f of result.filed) console.log(`filed ${f.id} for ${f.study}`);
  for (const w of result.wouldFile) console.log(`would file for ${w.study}: ${w.title}`);
  for (const u of result.unreadable) console.log(`unreadable concern record ${u.id} (${u.file}): ${u.error}`);
  for (const e of result.errors) console.error(`filing for ${e.study} failed, the next daily run tries again: ${e.error}`);
  process.exitCode = result.unreadable.length > 0 ? 1 : 0;
}

module.exports = { run, scan, lastCheckAt, studyBody };
