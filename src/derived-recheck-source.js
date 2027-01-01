'use strict';

// derived-recheck-source.js -- the derived_recheck task source (step 1 of 2). Nothing calls it yet; step 2 registers it and calls these.
// nextDerivedRecheckTask(opts) is synchronous and writes nothing. It returns null or ONE plain task object for the oldest waiting derived_task finding
// whose newest verdict line does not already decide it (same cited-file hashes and same acts value).
// handleRecheckTask(task, opts) is async. It asks the local model (derived-recheck.js), appends ONE JSON line per verdict to derived-recheck.jsonl in the
// pipeline folder (the parent of queueDir), and only then acts on the verdict.
// Acts only when AGENT_MANAGER_DERIVED_RECHECK_ACTS is exactly true. Without it no queue file moves; each verdict is still logged, as 'would ...'.
// STILL_TRUE stamps recheckedAt (free for builds). FIXED or NOT_A_TASK archive the finding with the verdict and proof line as the reason, and the queue
// entry is removed only after the archive write succeeds. Premium, pinned or human-queued findings are never archived.
// CANNOT_TELL and protected findings get a marker for the dev manager. A finding that vanished or changed during the read is left unwritten, for the dev manager.
// A failed verdict-log append moves nothing and returns the failure. A rejected model call writes no verdict line.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const gate = require('./derived-gate.js');
const { recheckFinding } = require('./derived-recheck.js');

const ACTS_ENV = 'AGENT_MANAGER_DERIVED_RECHECK_ACTS';
const ARCHIVE_PARTS = ['done', '_archived_no_action'];
const LOG_NAME = 'derived-recheck.jsonl';
const DOMAIN = 'derived_recheck';

const actsEnabled = (env = process.env) => String(env[ACTS_ENV] || '').trim() === 'true';
const isProtected = (task) => !!(task.premiumPriority || task.humanQueued || task.pinnedWorker);
const writeJson = (p, data) => fs.writeFileSync(p, JSON.stringify(data, null, 2));
const logPathFor = (queueDir) => path.join(path.dirname(queueDir), LOG_NAME);

// Sha256 of each cited file as it reads now; 'missing' when it cannot be read. Keyed by path.
function hashCited(task, readFile) {
  const out = {};
  for (const file of gate.citedPaths(task)) {
    // A reader with hashOf answers from its listing; a plain readFile is hashed as before.
    if (readFile && typeof readFile.hashOf === 'function') { out[file] = readFile.hashOf(file); continue; }
    let text = null;
    try { text = readFile(file); } catch { text = null; }
    out[file] = typeof text === 'string' ? crypto.createHash('sha256').update(text).digest('hex') : 'missing';
  }
  return out;
}

const sameHashes = (a, b) => {
  const ka = Object.keys(a || {});
  return ka.length === Object.keys(b || {}).length && ka.every((k) => a[k] === b[k]);
};

// A derived_task finding read from disk, or null when it is missing, unreadable or not a finding.
function loadFinding(file) {
  let task = null;
  try { task = gate.readJson(file); } catch { return null; }
  return task && typeof task === 'object' && task.source === 'derived_task' ? task : null;
}

// Waiting findings in derived/, oldest first (by modification time, then name).
function waitingFindings(queueDir) {
  const dir = path.join(queueDir, 'derived');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const rows = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try { rows.push({ name, file, mtime: fs.statSync(file).mtimeMs }); } catch { /* vanished meanwhile */ }
  }
  return rows.sort((a, b) => (a.mtime - b.mtime) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// The newest verdict line per finding id. Missing log = empty. Any other read error is thrown to the caller.
function latestVerdicts(logPath) {
  const latest = new Map();
  let text;
  try { text = fs.readFileSync(logPath, 'utf8'); } catch (err) {
    if (err && err.code === 'ENOENT') return latest;
    throw err;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry && typeof entry.findingId === 'string') latest.set(entry.findingId, entry);
  }
  return latest;
}

function appendVerdict(logPath, entry) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\n');
}

// True when the newest verdict already decides this finding. An archive that was wanted but did not happen (a FIXED or NOT_A_TASK logged
// with acts on for an unprotected finding that is still waiting) is not decided: it is asked again.
function alreadyDecided(entry, task, hashes, acts) {
  if (!entry || entry.acts !== acts || !sameHashes(entry.hashes, hashes)) return false;
  if (acts && !isProtected(task) && (entry.verdict === 'FIXED' || entry.verdict === 'NOT_A_TASK')) return false;
  return true;
}

// Synchronous and writes nothing. Returns null or one plain task object for the oldest finding that is not already decided.
function nextDerivedRecheckTask({ queueDir, readFile, env = process.env, log = (line) => console.error(line) } = {}) {
  if (!queueDir || typeof readFile !== 'function') return null;
  const acts = actsEnabled(env);
  let latest;
  try { latest = latestVerdicts(logPathFor(queueDir)); } catch { return null; }
  for (const row of waitingFindings(queueDir)) {
    const task = loadFinding(row.file);
    if (!task) continue;
    const findingId = task.id || row.name.slice(0, -5);
    let hashes;
    try { hashes = hashCited(task, readFile); } catch (err) {
      log(`derived-recheck: ${findingId} the cited files could not be read (${err.message}), so no finding is offered; for the dev manager`);
      return null;
    }
    if (alreadyDecided(latest.get(findingId), task, hashes, acts)) continue;
    return {
      id: `derived-recheck-${findingId}`,
      domain: DOMAIN,
      source: DOMAIN,
      title: task.title || findingId,
      promptContext: { findingId, findingFile: row.file },
    };
  }
  return null;
}

function stampTask(file, task, nowIso) {
  task.recheckedAt = nowIso;
  task.history = (Array.isArray(task.history) ? task.history : []).concat([{ stage: 'rechecked', at: nowIso, detail: 'derived-recheck: STILL_TRUE, the finding still holds in the code shown' }]);
  writeJson(file, task);
}

function markTask(file, task, verdict, reason, nowIso) {
  if (!fs.existsSync(file)) throw new Error('the queue entry is already gone');
  task.recheckMarker = { verdict, reason, at: nowIso, forDevManager: true };
  writeJson(file, task);
}

// Archive first; the queue entry is removed only after the archive copy is written. An existing archive copy is never overwritten.
function archiveTask(queueDir, file, task, verdict, proof, nowIso) {
  const dest = path.join(queueDir, ...ARCHIVE_PARTS, path.basename(file));
  if (fs.existsSync(dest)) throw new Error('an archive copy already exists');
  const reason = `${verdict}: ${proof}`;
  const copy = { ...task, terminalDisposition: task.terminalDisposition || 'abandoned' };
  copy.autoRetired = { rule: 'derived-recheck', verdict, reason, at: nowIso };
  copy.history = (Array.isArray(task.history) ? task.history : []).concat([{ stage: 'abandoned', at: nowIso, detail: `auto-retired (derived-recheck ${reason})` }]);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { writeJson(dest, copy); } catch (err) {
    try { fs.unlinkSync(dest); } catch { /* no partial copy left */ }
    throw err;
  }
  fs.unlinkSync(file);
}

function outcome(findingId, verdict, decision, ok, reason) {
  return { id: findingId, verdict, decision, ok, reason };
}

async function handleRecheckTask(task, { queueDir, readFile, ask, log = (line) => console.error(line), now = Date.now(), env = process.env } = {}) {
  const ctx = (task && task.promptContext) || {};
  const findingId = String(ctx.findingId || '');
  const file = ctx.findingFile || path.join(queueDir, 'derived', `${findingId}.json`);
  const nowIso = new Date(now).toISOString();
  const acts = actsEnabled(env);
  const logPath = logPathFor(queueDir);

  const before = loadFinding(file);
  const title = (before && before.title) || (task && task.title) || findingId;
  let hashes = {};
  if (before) {
    try { hashes = hashCited(before, readFile); } catch (err) {
      const why = `the cited files could not be read (${err.message}), so the finding is left as it is; for the dev manager`;
      log(`derived-recheck: ${findingId} ${why}`);
      return outcome(findingId, null, 'hold', false, why);
    }
  }

  let result;
  if (before) {
    let askFailed = false;
    const guardedAsk = async (prompt) => {
      try { return await ask(prompt); } catch (err) { askFailed = true; throw err; }
    };
    result = await recheckFinding(before, { readFile, ask: guardedAsk });
    if (askFailed) {
      const reason = 'the model call failed, so no verdict line is written and the finding stays waiting';
      log(`derived-recheck: ${findingId} ${reason}`);
      return outcome(findingId, null, 'hold', false, reason);
    }
    const fresh = loadFinding(file);
    let freshHashes = null;
    try { freshHashes = fresh ? hashCited(fresh, readFile) : null; } catch { freshHashes = null; }
    if (!fresh || !freshHashes || !sameHashes(hashes, freshHashes)) {
      const reason = 'the finding changed or vanished during the read, so it is left unwritten; for the dev manager';
      log(`derived-recheck: ${findingId} ${reason}`);
      return outcome(findingId, result.verdict, 'hold', false, reason);
    }
  } else {
    result = { verdict: 'CANNOT_TELL', reason: 'the finding is gone from derived/, so there is nothing to check', proof: null };
  }

  const verdict = result.verdict;
  const reason = result.reason;
  try {
    appendVerdict(logPath, { findingId, title, verdict, proof: result.proof || null, reason, hashes, acts, at: nowIso });
  } catch (err) {
    const why = `the verdict log could not be written (${err.message}), so the finding is not moved; for the dev manager`;
    log(`derived-recheck: ${findingId} ${why}`);
    return outcome(findingId, verdict, 'hold', false, why);
  }

  if (!before) {
    log(`derived-recheck: ${findingId} CANNOT_TELL -> hold: ${reason}`);
    return outcome(findingId, verdict, 'hold', true, reason);
  }

  let decision = 'hold';
  let why = reason;
  try {
    if (verdict === 'STILL_TRUE') {
      decision = 'stamp';
      if (acts) stampTask(file, before, nowIso);
    } else if ((verdict === 'FIXED' || verdict === 'NOT_A_TASK') && !isProtected(before)) {
      decision = 'archive';
      if (acts) archiveTask(queueDir, file, before, verdict, result.proof, nowIso);
    } else {
      if (verdict === 'FIXED' || verdict === 'NOT_A_TASK') why = 'protected (premium, pinned or human-queued), so never archived';
      if (acts) markTask(file, before, verdict, why, nowIso);
    }
  } catch (err) {
    decision = 'hold';
    why = `write failed (${err.message}), the queue entry is kept for the dev manager`;
    if (acts) { try { markTask(file, before, verdict, why, nowIso); } catch { /* the entry stays as it was */ } }
  }
  const shown = acts ? decision : `would ${decision}`;
  log(`derived-recheck: ${findingId} ${verdict} -> ${shown}: ${why}`);
  return outcome(findingId, verdict, shown, true, why);
}

// The reader for cited files: a file's content at origin/<default branch> of repoRoot. The branch comes from detectDefaultBranch (master in this repo, main elsewhere).
function defaultBranchReader(repoRoot) {
  const cp = require('child_process');
  // Looked up on each call, so every git program the reader runs goes through child_process.
  const execFileSync = (...args) => cp.execFileSync(...args);
  const { detectDefaultBranch } = require('./git-runner.js');
  const branch = detectDefaultBranch(repoRoot);
  let listing = null;
  // One git ls-tree on first use: repo-relative path -> blob id. Kept only in this reader. A failed or unparseable listing throws.
  const loadListing = () => {
    if (listing) return listing;
    const out = execFileSync('git', ['ls-tree', '-r', '-z', '--full-tree', `origin/${branch}`], { cwd: repoRoot, encoding: 'utf8', timeout: 30_000, maxBuffer: 512 * 1024 * 1024 });
    const map = new Map();
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      const meta = tab < 0 ? [] : rec.slice(0, tab).split(' ');
      if (meta.length !== 3 || !/^[0-7]{6}$/.test(meta[0]) || !/^[0-9a-f]+$/.test(meta[2])) throw new Error(`unparseable git ls-tree record: ${JSON.stringify(rec)}`);
      map.set(rec.slice(tab + 1), meta[2]);
    }
    listing = map;
    return map;
  };
  const read = (file) => execFileSync('git', ['show', `origin/${branch}:${file}`], { cwd: repoRoot, encoding: 'utf8', timeout: 30_000 });
  read.hashOf = (file) => { const map = loadListing(); return map.has(file) ? map.get(file) : 'missing'; };
  return read;
}

module.exports = { name: DOMAIN, readOnly: true, nextDerivedRecheckTask, handleRecheckTask, defaultBranchReader, ACTS_ENV, actsEnabled, hashCited, sameHashes, logPathFor };
