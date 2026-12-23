#!/usr/bin/env node
'use strict';

// sweep-overwritten-holds.js -- which (branch, sha) heads had a person hold overwritten by a later automatic merge?
//
//   node scripts/sweep-overwritten-holds.js <report-path> [--queue-dir <dir>]
//
// Reads the verdict store (<queue>/branch-verdicts.json) and the queue-events verdict journal
// (<pipeline dir>/queue-events/journal.jsonl, with journal.1.jsonl read first when it exists). The pipeline dir is the
// parent of the queue dir, the same as python/dashboard/branch_verdicts.py. Lists each (branch, sha) where a person hold
// is followed by an automatic merge while the hold still stands. Writes only the report file. Never writes the store or the journal.
//
// Exits non-zero and writes no report when the journal is missing or unreadable, so a partial result never looks clean.
// Malformed journal lines are skipped, counted, and listed by line number in the report.

const fs = require('fs');
const path = require('path');
const { isHeldForHead } = require('../src/verdict-hold-guard.js');

const AUTOMATIC_SOURCES = new Set(['deterministic', 'worker']);
const PERSON_SOURCES = new Set(['chat', 'manual']);
const STORE_NAME = 'branch-verdicts.json';
const USAGE = 'usage: node scripts/sweep-overwritten-holds.js <report-path> [--queue-dir <dir>]';

function parseArgs(argv) {
  const args = argv.slice(2);
  let queueDir = 'queue';
  let reportPath = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--queue-dir') {
      queueDir = args[++i];
      if (!queueDir) return { error: '--queue-dir needs a value' };
    } else if (arg.startsWith('--')) {
      return { error: `unknown option ${arg}` };
    } else if (reportPath === null) {
      reportPath = arg;
    } else {
      return { error: 'only one report path is accepted' };
    }
  }
  if (!reportPath) return { error: 'missing report path' };
  return { queueDir, reportPath };
}

// Returns { events, malformed }. Only verdict_recorded lines become events; other event types are ignored.
function parseJournal(text, file) {
  const events = [];
  const malformed = [];
  text.split('\n').forEach((raw, idx) => {
    const line = idx + 1;
    if (raw.trim() === '') return;
    let rec;
    try {
      rec = JSON.parse(raw);
    } catch (_err) {
      malformed.push({ file, line });
      return;
    }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      malformed.push({ file, line });
      return;
    }
    if (rec.type !== 'verdict_recorded') return;
    const complete = ['branch', 'sha', 'verdict', 'source'].every((k) => typeof rec[k] === 'string' && rec[k] !== '');
    if (!complete) {
      malformed.push({ file, line });
      return;
    }
    events.push({
      where: `${file}:${line}`,
      rec: { branch: rec.branch, sha: rec.sha, verdict: rec.verdict, source: rec.source },
    });
  });
  return { events, malformed };
}

// Walks the events in journal order, grouped by (branch, sha). A person hold starts a hold on that head; a later person
// verdict other than hold ends it; an automatic merge while the hold still stands is one finding and ends the hold.
function findOverwrittenHolds(events) {
  const holds = new Map();
  const findings = [];
  for (const ev of events) {
    const { branch, sha, verdict, source } = ev.rec;
    const key = `${branch}\u0000${sha}`;
    if (PERSON_SOURCES.has(source)) {
      if (verdict === 'hold') holds.set(key, ev);
      else holds.delete(key);
      continue;
    }
    if (!AUTOMATIC_SOURCES.has(source)) continue;
    const hold = holds.get(key);
    if (!hold) continue;
    if (!isHeldForHead(hold.rec)) {
      holds.delete(key);
      continue;
    }
    if (verdict === 'merge') {
      findings.push({ branch, sha, hold, merge: ev });
      holds.delete(key);
    }
  }
  return findings;
}

// Returns { state, data }. A missing store is 'absent' and an unreadable one is 'unreadable'; neither stops the sweep.
function readStore(storePath) {
  try {
    const data = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    return { state: 'present', data: data && typeof data === 'object' ? data : {} };
  } catch (err) {
    return { state: err.code === 'ENOENT' ? 'absent' : 'unreadable', data: {} };
  }
}

function storeNow(store, branch, sha) {
  const perBranch = store.data[branch];
  const rec = perBranch && typeof perBranch === 'object' ? perBranch[sha] : undefined;
  return rec && typeof rec === 'object' ? `${rec.verdict} (${rec.source})` : 'no record';
}

function renderReport({ storePath, store, journalPaths, malformed, findings, summary }) {
  const lines = [];
  lines.push('OVERWRITTEN HOLDS SWEEP');
  lines.push('');
  lines.push(`store: ${storePath} (${store.state})`);
  lines.push('journal:');
  for (const p of journalPaths) lines.push(`  ${p}`);
  lines.push('');
  lines.push(`findings: ${findings.length}`);
  lines.push(`malformed lines: ${malformed.length}`);
  for (const m of malformed) lines.push(`  ${m.file} line ${m.line}`);
  findings.forEach((f, i) => {
    lines.push('');
    lines.push(`${i + 1}. branch`);
    lines.push(`   ${f.branch}`);
    lines.push(`   sha ${f.sha}`);
    lines.push(`   hold  ${f.hold.where} (${f.hold.rec.source})`);
    lines.push(`   merge ${f.merge.where} (${f.merge.rec.source})`);
    lines.push(`   store now: ${f.storeNow}`);
  });
  lines.push('');
  lines.push(summary);
  return `${lines.join('\n')}\n`;
}

// Runs the sweep and writes the report. Throws, before any write, when the journal cannot be read.
function sweep({ queueDir, reportPath }) {
  const queuePath = path.resolve(queueDir);
  const journalDir = path.join(path.dirname(queuePath), 'queue-events');
  const rotated = path.join(journalDir, 'journal.1.jsonl');
  const current = path.join(journalDir, 'journal.jsonl');

  const events = [];
  const malformed = [];
  const journalPaths = [];
  // journal.jsonl must exist and be readable; a throw here means no report is written.
  const candidates = fs.existsSync(rotated) ? [rotated, current] : [current];
  for (const p of candidates) {
    const parsed = parseJournal(fs.readFileSync(p, 'utf8'), path.basename(p));
    events.push(...parsed.events);
    malformed.push(...parsed.malformed);
    journalPaths.push(p);
  }

  const storePath = path.join(queuePath, STORE_NAME);
  const store = readStore(storePath);
  const findings = findOverwrittenHolds(events).map((f) => ({ ...f, storeNow: storeNow(store, f.branch, f.sha) }));

  const summary = `summary: ${findings.length} finding(s), ${malformed.length} malformed line(s). inputs: ${[storePath, ...journalPaths].join(', ')}`;
  const text = renderReport({ storePath, store, journalPaths, malformed, findings, summary });
  fs.writeFileSync(reportPath, text);
  return { findings, malformed, summary, reportPath };
}

module.exports = { parseArgs, parseJournal, findOverwrittenHolds, sweep };

if (require.main === module) {
  const parsed = parseArgs(process.argv);
  if (parsed.error) {
    process.stderr.write(`sweep-overwritten-holds: ${parsed.error}\n${USAGE}\n`);
    process.exit(2);
  }
  try {
    const r = sweep(parsed);
    process.stdout.write(`wrote ${r.reportPath}: ${r.findings.length} finding(s), ${r.malformed.length} malformed line(s)\n`);
  } catch (err) {
    process.stderr.write(`sweep-overwritten-holds: ${err.message}; no report written\n`);
    process.exit(1);
  }
}
