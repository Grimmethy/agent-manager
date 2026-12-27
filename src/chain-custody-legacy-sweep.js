'use strict';
// Legacy sweep: one pass over <pipelineDir>/queue. It classifies stranded records, groups them into cases,
// hands each case to the injected opts.handOff and re-counts. It moves and edits no record file.
const fs = require('fs');
const path = require('path');
const { classify } = require('./lib/failure-reader');

const SKIP_STATES = new Set(['worklogs', 'pending_verdicts', 'done', '_archived_no_action']);

function scanQueue(pipelineDir) {
  const queue = path.join(pipelineDir, 'queue');
  const records = [];
  const unclassified = [];
  let entries;
  try { entries = fs.readdirSync(queue, { withFileTypes: true }); } catch { return { records, unclassified }; }
  const states = entries.filter((e) => e.isDirectory() && !SKIP_STATES.has(e.name)).map((e) => e.name).sort();
  for (const state of states) {
    const dir = path.join(queue, state);
    let names;
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { continue; }
    for (const name of names) {
      const id = name.slice(0, -5);
      const file = path.join(dir, name);
      try {
        const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) throw new Error('record is not an object');
        records.push({ id, state, file, rec, category: classify(undefined, rec) });
      } catch { unclassified.push(id); }
    }
  }
  return { records, unclassified };
}

// Cause text is used only to group records; it is never returned.
function causeText(rec) {
  const nc = rec.needsClarification && typeof rec.needsClarification === 'object' ? rec.needsClarification : {};
  return [nc.reason, nc.openQuestions, rec.blockedReason].filter((x) => typeof x === 'string' && x.trim()).join(' ');
}

// The shared non-empty string value of a field across all records, or null.
function sharedValue(recs, field) {
  const first = recs[0].rec[field];
  if (typeof first !== 'string' || !first.trim()) return null;
  return recs.every((r) => r.rec[field] === first) ? first : null;
}

function levelFor(recs) {
  if (sharedValue(recs, 'featureSlug')) return 'feature-developer';
  if (sharedValue(recs, 'module')) return 'general-developer';
  return 'design-gap';
}

function buildCases(records) {
  const groups = new Map();
  for (const r of records) {
    const key = r.category + '||' + causeText(r.rec);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const cases = [];
  for (const recs of groups.values()) {
    recs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const taskIds = recs.map((r) => r.id);
    cases.push({
      taskId: taskIds[0],
      taskIds,
      causeClass: recs[0].category,
      attempt: 1,
      level: levelFor(recs),
      featureId: sharedValue(recs, 'featureId') ?? sharedValue(recs, 'featureSlug'),
      module: sharedValue(recs, 'module'),
    });
  }
  return cases;
}

function tally(records) {
  const counts = {};
  for (const r of records) counts[r.category] = (counts[r.category] || 0) + 1;
  return counts;
}

async function runLegacySweep(pipelineDir, opts) {
  if (typeof opts?.handOff !== 'function') throw new Error('runLegacySweep requires opts.handOff to be a function');
  const startedAt = Date.now();
  const first = scanQueue(pipelineDir);
  const before = tally(first.records);
  const cases = buildCases(first.records);
  const failed = [];
  for (const caseObj of cases) {
    try {
      const ok = await opts.handOff(caseObj);
      if (ok === false) throw new Error('hand-off returned false');
    } catch {
      failed.push(...caseObj.taskIds);
    }
  }
  const after = tally(scanQueue(pipelineDir).records);
  return { before, after, cases, unclassified: first.unclassified, failed, durationMs: Date.now() - startedAt };
}

// Event-only rules watch (shaped like watchHostPause): an fs.watch, no timer, no poll.
// onChange(rulesPath) runs when the rules file's hash differs from the last one seen. Events that arrive
// during a run set one pending flag, which triggers one re-check after the run. A watch error is logged
// as 'rules watch down' and the handle reports status 'down'; nothing is closed or re-armed.
function hashText(buf) { return require('crypto').createHash('sha256').update(buf).digest('hex'); }

function watchRules(rulesPath, onChange, deps = {}) {
  const fsImpl = deps.fs || fs;
  const hash = deps.hash || hashText;
  const log = deps.log || ((msg) => console.error(msg));
  const handle = { status: 'up', close: () => {} };
  let watcher = null;
  let lastHash;
  let running = false;
  let pending = false;

  const down = (err) => {
    handle.status = 'down';
    log(`rules watch down: ${rulesPath}: ${err && err.message ? err.message : err}`);
  };

  const check = () => {
    let h;
    try { h = hash(fsImpl.readFileSync(rulesPath)); } catch (err) { down(err); return; }
    if (h === lastHash) return;
    lastHash = h;
    running = true;
    try { onChange(rulesPath); } catch (err) { log(`rules watch: onChange failed: ${err && err.message ? err.message : err}`); }
    finally { running = false; }
    if (pending) { pending = false; check(); }
  };

  const onEvent = (eventType) => {
    if (eventType === 'rename') reopen();
    if (running) { pending = true; return; }
    check();
  };

  const open = () => {
    watcher = fsImpl.watch(rulesPath, onEvent);
    if (watcher && typeof watcher.on === 'function') watcher.on('error', down);
  };

  const reopen = () => {
    try { if (watcher && typeof watcher.close === 'function') watcher.close(); } catch (_) { /* already closed */ }
    watcher = null;
    try { open(); } catch (err) { down(err); }
  };

  handle.close = () => {
    try { if (watcher && typeof watcher.close === 'function') watcher.close(); } catch (_) { /* already closed */ }
    watcher = null;
  };

  try { open(); } catch (err) { down(err); }
  return handle;
}

module.exports = { runLegacySweep, watchRules };

// CLI: node src/chain-custody-legacy-sweep.js <pipelineDir>
// Dry run: no hand-off is wired in this step, so every case is reported as not handed off and nothing moves.
// Each run also writes `ceo-status.json` in the pipeline dir so the CEO dashboard can render one column
// per stuck category (plus one for unclassified) with before/after counts and the unclassified id list.
if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) {
    process.stderr.write('usage: node src/chain-custody-legacy-sweep.js <pipelineDir>\n');
    process.exitCode = 2;
  } else {
    const { formatStatus, writeStatus } = require('./ceo-status-surface.js');
    const statusPath = path.join(dir, 'ceo-status.json');
    runLegacySweep(dir, { handOff: async () => false }).then(
      async (out) => {
        try {
          const status = formatStatus(out);
          await writeStatus(status, statusPath);
        } catch (err) {
          process.stderr.write(`ceo-status write failed: ${err && err.message ? err.message : err}\n`);
        }
        process.stdout.write(`${JSON.stringify(out)}\n`);
      },
      (err) => { process.stderr.write(`${err && err.message ? err.message : err}\n`); process.exitCode = 1; }
    );
  }
}
