// One-shot backfill of featureSlug on open task records. Run by a person, never by a timer.
//   node src/feature-slug-backfill.js [--write] [--pipeline-dir <dir>]
// Default is a dry run. A slug is used only when the record's own text names it exactly as
// "of feature '<slug>'" near its start. A hub piece with no usable own text inherits its parent's
// slug from queue/coordinating/<hub id>.json. Existing featureSlug values are never overwritten.
// With --write only the featureSlug field is added, written with the same atomic writer the queue uses.

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('./atomic-write.js');
const { hubIdForTask } = require('./hub-priority.js');

const OPEN_STATES = ['adhoc', 'pending', 'blocked', 'needs-clarification', 'coordinating'];
const FEATURE_RE = /of feature '([a-z0-9][a-z0-9-]*)'/;
const TEXT_WINDOW = 300;

// The slug named by a record's own promptContext.rawText, or null.
function ownSlug(record) {
  const text = record && record.promptContext && typeof record.promptContext.rawText === 'string'
    ? record.promptContext.rawText : '';
  const m = FEATURE_RE.exec(text.slice(0, TEXT_WINDOW));
  return m ? m[1] : null;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function listOpenRecords(pipelineDir) {
  const out = [];
  for (const state of OPEN_STATES) {
    const dir = path.join(pipelineDir, 'queue', state);
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      out.push({ state, name, file: path.join(dir, name) });
    }
  }
  return out;
}

// Slug of a hub: its own featureSlug, else the slug its own text names. Cached per hub id.
function hubSlug(pipelineDir, hubId, cache) {
  if (cache.has(hubId)) return cache.get(hubId);
  const hub = readJson(path.join(pipelineDir, 'queue', 'coordinating', `${hubId}.json`));
  let slug = null;
  if (hub && typeof hub === 'object') {
    if (typeof hub.featureSlug === 'string' && hub.featureSlug.trim()) slug = hub.featureSlug.trim();
    else slug = ownSlug(hub);
  }
  cache.set(hubId, slug);
  return slug;
}

// Decide what each open record needs. Nothing is written here.
function planRecords(pipelineDir) {
  const cache = new Map();
  return listOpenRecords(pipelineDir).map((entry) => {
    const base = { state: entry.state, name: entry.name, file: entry.file };
    const record = readJson(entry.file);
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      return { ...base, action: 'unreadable' };
    }
    if (typeof record.featureSlug === 'string' && record.featureSlug.trim()) {
      return { ...base, action: 'has-slug', record };
    }
    const own = ownSlug(record);
    if (own) return { ...base, action: 'stamp', slug: own, source: 'own text', record };
    const hubId = hubIdForTask(record);
    if (hubId) {
      const slug = hubSlug(pipelineDir, hubId, cache);
      if (slug) return { ...base, action: 'stamp', slug, source: 'hub parent', hubId, record };
      return { ...base, action: 'hub-unresolved', hubId, record };
    }
    return { ...base, action: 'no-feature', record };
  });
}

// Plan every open record; with write=true also stamp the planned ones. Returns the report lines and totals.
function runBackfill(pipelineDir, { write = false } = {}) {
  const plans = planRecords(pipelineDir);
  const totals = { stamp: 0, 'has-slug': 0, 'no-feature': 0, 'hub-unresolved': 0, unreadable: 0 };
  const lines = [];
  for (const p of plans) {
    totals[p.action] += 1;
    const label = `${p.state}/${p.name}`;
    if (p.action === 'stamp') {
      lines.push(`${label}  ${write ? 'stamped' : 'would stamp'} ${p.slug}  (from ${p.source})`);
      if (write) writeJsonAtomicSync(p.file, { ...p.record, featureSlug: p.slug });
    } else {
      lines.push(`${label}  ${p.action}`);
    }
  }
  return { lines, totals, write };
}

function parseArgs(argv) {
  const opts = { write: false, pipelineDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--write') opts.write = true;
    else if (a === '--pipeline-dir') opts.pipelineDir = argv[++i] || null;
    else throw new Error(`feature-slug-backfill: unknown argument ${a}`);
  }
  return opts;
}

function main(argv, out = (s) => process.stdout.write(s)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    out(`${e.message}\nusage: node src/feature-slug-backfill.js [--write] [--pipeline-dir <dir>]\n`);
    return 2;
  }
  const pipelineDir = path.resolve(
    opts.pipelineDir || String(process.env.AGENT_MANAGER_PIPELINE_DIR || '').trim() || process.cwd(),
  );
  const result = runBackfill(pipelineDir, { write: opts.write });
  for (const line of result.lines) out(`${line}\n`);
  const t = result.totals;
  out(`\ntotals: ${opts.write ? 'stamped' : 'would stamp'} ${t.stamp}, already has slug ${t['has-slug']}, no feature ${t['no-feature']}, hub unresolved ${t['hub-unresolved']}, unreadable ${t.unreadable}\n`);
  out(opts.write ? 'written.\n' : 'dry run: nothing written (use --write to stamp).\n');
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { ownSlug, planRecords, runBackfill, parseArgs, main, OPEN_STATES };
