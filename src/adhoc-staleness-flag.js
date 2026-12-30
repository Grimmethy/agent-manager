'use strict';

// Adhoc "dead task" flag sweep (2026-09-03, Grimmethy: "there still needs to be a
// systematic way to identify that these tasks are no longer valid" -- deleting stays a
// human decision, but a human needs a signal telling them WHICH tasks and WHY).
//
// Runs every watchdog tick over queue/blocked/ + queue/needs-clarification/ + queue/coordinating/. For each task
// that trips a deterministic staleness criterion (staleness-audit.js's findStaleness
// Candidates, now with `already-implemented` / `invalid-premise` / `duplicate-of` /
// `decompose-loop`) it stamps a `stalenessFlag` on the task IN PLACE -- it never moves,
// archives, or deletes anything. A human acts on it from the dashboard (the existing
// /api/task/<state>/<id>/archive button, or the new "Keep" button that sets a cooldown).
//
//   high confidence   -> stamp the flag directly, no model call
//   medium confidence -> a local CONFIRM/DENY majority vote (auto-confirm-review.js's
//                        pattern) can promote it to high or drop it with a cooldown;
//                        inconclusive leaves the medium flag for the human
//   stale-age only    -> left entirely to the staleness_audit SOURCE's model recheck
//
// Idempotent: a task that already carries a fresh flag for the same reason, or an
// unexpired `stalenessKeep` cooldown, is skipped. Kill switch:
// AGENT_MANAGER_ADHOC_STALENESS_FLAG=false.

const fs = require('fs');
const path = require('path');
const { getConfig } = require('./config.js');
const { appendHistoryEvent } = require('./task-history.js');
const { isForgePause } = require('./gpu-guard.js');
const { findStalenessCandidates } = require('./staleness-audit.js');
const { classifyVote } = require('./auto-confirm-review.js');
const { normalizeTaskTokens, dupSimilarityThreshold, sharedFileTargets } = require('./staleness-audit-dedup.js');
const { jaccardSimilarity } = require('./text-similarity.js');
const { siblingsShareFeatureOrChain } = require('./staleness-feature-preamble.js');
const { performance } = require('perf_hooks');
const { createRealGitRunner } = require('./git-runner.js');
const { gitTimeoutMs } = require('./lib/git-timeout.js');
const { tickCacheKey } = require('./stacked-grounding.js');

const SCAN_DIRS = ['blocked', 'needs-clarification', 'coordinating'];
const CORPUS_DIRS = ['pending', 'drafting', 'blocked', 'needs-clarification', 'coordinating', 'adhoc', 'approved', 'review'];
const DONE_STATES = new Set(['done', 'merged', 'applied-direct', 'archived', 'filed']);
const FLAG_TTL_MS = 3 * 24 * 60 * 60 * 1000;        // re-evaluate a stamped flag after this long
const KEEP_COOLDOWN_MS = 21 * 24 * 60 * 60 * 1000;  // "Keep" suppresses re-flagging for this long
const RECENT_DONE_LIMIT = 400;
const VOTES = Number(process.env.AGENT_MANAGER_ADHOC_STALENESS_VOTES) || 3;
const MIN_AGREEING = Number(process.env.AGENT_MANAGER_ADHOC_STALENESS_MIN_AGREEING) || 2;
// The medium-confidence CONFIRM/DENY vote is OFF by default: each candidate is 3 local
// 27B calls that contend on the GPU single-flight lock with the workers, and a sweep with
// 7 candidates blocked the whole watchdog loop for ~6 minutes a tick (caught live
// 2026-09-03). A medium flag + its evidence is already enough for the human to act on.
// Turn the vote on with AGENT_MANAGER_ADHOC_STALENESS_VOTE=true; even then it is capped
// at MAX_VOTES_PER_SWEEP per tick (unvoted mediums stamp directly and get a turn later).
const VOTE_ENABLED = process.env.AGENT_MANAGER_ADHOC_STALENESS_VOTE === 'true';
const MAX_VOTES_PER_SWEEP = Number(process.env.AGENT_MANAGER_ADHOC_STALENESS_MAX_VOTES_PER_SWEEP) || 2;

// --- classification -----------------------------------------------------------------

// True when the task text signals an intent to CREATE a new file rather than operate on
// an existing one. Used to suppress `invalid-premise` (which presumes the file should
// already exist) for tasks whose own words say they are creating something new.
function isNewFileIntent(taskText) {
  if (typeof taskText !== 'string') return false;
  const t = taskText.toLowerCase();
  // "(new)" anywhere in the text is a strong signal (common in task titles like
  // "add foo (new)").
  if (/\(new\)/i.test(t)) return true;
  // "create <path>", "add a new <path>", "new <path>" patterns.
  if (/\b(create|add\s+(?:a\s+)?new|new\s+)\S/i.test(t)) return true;
  return false;
}

// candidate: { task, reasons[], evidence[], duplicateOf, touchedFiles[] } from
// findStalenessCandidates. Returns { reason, disposition, confidence, evidence[] } or null
// (nothing this module acts on -- e.g. stale-age only).
//
// `taskText` is the raw prompt text of the task (from candidate.task.promptContext.rawText
// or candidate.task.title), passed in by the caller so this pure function can decide whether
// the task's own words indicate it intends to CREATE a new file rather than reference an
// existing one. When the text says "new", "create", "add a new file", or contains "(new)",
// the invalid-premise classification is suppressed -- the task is asking to create something
// that does not yet exist, so the premise is not invalid.
function classifyStaleTask(candidate, taskText) {
  const r = new Set(candidate.reasons || []);
  const dup = candidate.duplicateOf || null;
  const ev = Array.isArray(candidate.evidence) ? candidate.evidence.slice() : [];

  const mk = (reason, disposition, confidence, extra = [], confidenceSource = 'heuristic-default') => ({
    reason, disposition: (candidate.featureGuarded && disposition === 'retire') ? 'review' : disposition, confidence, evidence: [...ev, ...extra], confidenceSource,
  });

  // High-confidence deterministic -- nothing left to build.
  if (r.has('already-implemented-strong')) return mk('already-implemented', 'retire', 'high', [], 'deterministic-rule');
  // If the task text itself says it creates a new file, the invalid-premise claim
  // (which presumes the file should already exist) has a false premise.
  if (r.has('invalid-premise') && isNewFileIntent(taskText)) return null;
  if (r.has('invalid-premise')) return mk('invalid-premise', 'retire', 'high', [], 'deterministic-rule');
  // The overlap is high but the titles name different work (steps of a series, studies of different parts): a person looks, nothing is stamped 'high, retire'.
  if (dup && dup.titlesDiffer) return mk('duplicate-of', 'review', 'medium', [`the matched task ${dup.id} has a different title: likely a sibling step, not the same work`]);
  // Deliberately conservative: a duplicate-of match is rated retire only when both records share at least one normalized file target
  // (sharedFileTargets). Records with no Files lines, or with different files, are never rated retire on token overlap alone.
  const sharedFiles = dup ? sharedFileTargets(candidate.task, dup.record || null) : [];
  if (dup && sharedFiles.length === 0) return mk('similar text, different files', 'review', 'low', [`token overlap with ${dup.id} but no shared file target: not rated retire`]);
  if (dup && !dup.hubCapped && DONE_STATES.has(String(dup.state))) {
    return mk('duplicate-of', 'retire', 'high', [`the matched task ${dup.id} is already ${dup.state} and shares file target(s): ${sharedFiles.join(', ')}`], 'deterministic-rule');
  }

  // Medium -- a human (or a vote) should confirm.
  if (dup) return mk('duplicate-of', 'retire', 'medium', [`overlaps live task ${dup.id} (${dup.state || 'queued'}) and shares file target(s): ${sharedFiles.join(', ')}`]);
  if (r.has('decompose-loop')) {
    return mk('decompose-loop', 're-scope', 'medium',
      ['every draft attempt chose to decompose and never produced usable pieces -- re-file as a product_spec or split into smaller adhoc tasks by hand']);
  }
  if (r.has('possibly-resolved') && (r.has('retries-exhausted') || r.has('fabrication-repeat'))) {
    ev.push(`(also: files this task names were committed to after it was filed: ${(candidate.touchedFiles || []).join(', ')})`);
  }
  if (r.has('fabrication-repeat')) {
    return mk('fabrication-repeat', 'capability-ceiling', 'medium',
      ['repeatedly rejected for fabricated/ungrounded content -- the local model cannot ground this; needs a human or a Claude-opt-in run']);
  }
  if (r.has('retries-exhausted')) {
    return mk('retries-exhausted', 'capability-ceiling', 'medium',
      ['the pipeline exhausted its automatic retries and will never touch this again on its own -- needs a human decision or a Claude-opt-in run']);
  }

  // possibly-resolved alone, or stale-age alone -> the staleness_audit source's model
  // recheck owns these; nothing for this module to stamp.
  return null;
}

// --- flag write ---------------------------------------------------------------------

function existingFlagIsFresh(task, reason, now) {
  const f = task.stalenessFlag;
  if (!f || f.reason !== reason) return false;
  const t = Date.parse(f.flaggedAt || '');
  return Number.isFinite(t) && now - t < FLAG_TTL_MS;
}

function keepCooldownActive(task, now) {
  const k = task.stalenessKeep;
  if (!k) return false;
  const until = Date.parse(k.until || '');
  return Number.isFinite(until) && until > now;
}

function writeFlag(taskFilePath, task, flag, now) {
  task.stalenessFlag = {
    reason: flag.reason,
    disposition: flag.disposition,
    confidence: flag.confidence,
    confidenceSource: flag.confidenceSource || 'heuristic-default',
    evidence: flag.evidence,
    flaggedAt: new Date(now).toISOString(),
    votedAt: flag.votedAt || null,
    voteResult: flag.voteResult || null,
  };
  appendHistoryEvent(task, 'advisory',
    `staleness flag: ${flag.reason} (${flag.confidence}, ${flag.disposition}) -- ${flag.evidence[0] || ''}`.slice(0, 400));
  // NOTE: Between the re-check in the sweep (verifySameQueueState) and this write, the
  // file could be deleted or moved by another process. Opening with 'r+' (read-write,
  // file must exist) ensures a missing file fails with ENOENT instead of silently creating
  // a ghost record at the stale path. The residual race window is the brief interval
  // between the existence check and this open() -- acceptably small for a local filesystem
  // operation but not zero.
  let fd;
  try {
    fd = fs.openSync(taskFilePath, 'r+');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      console.error(`[adhoc-staleness-flag] ${task.id}: skipping write, file no longer at captured path ${taskFilePath}`);
      return false;
    }
    throw e;
  }
  fs.closeSync(fd);
  fs.writeFileSync(taskFilePath, JSON.stringify(task, null, 2));
  return true;
}

function writeKeep(taskFilePath, task, reason, now) {
  delete task.stalenessFlag;
  task.stalenessKeep = { until: new Date(now + KEEP_COOLDOWN_MS).toISOString(), by: 'staleness-vote', reason };
  appendHistoryEvent(task, 'advisory', `staleness flag dropped by CONFIRM/DENY vote -- ${reason}`.slice(0, 300));
  // NOTE: Same residual race window as writeFlag -- file could be deleted between
  // re-check and this open(). 'r+' fails with ENOENT if the file is gone, preventing
  // a ghost Keep record at a stale path.
  let fd;
  try {
    fd = fs.openSync(taskFilePath, 'r+');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      console.error(`[adhoc-staleness-flag] ${task.id}: skipping keep write, file no longer at captured path ${taskFilePath}`);
      return false;
    }
    throw e;
  }
  fs.closeSync(fd);
  fs.writeFileSync(taskFilePath, JSON.stringify(task, null, 2));
  return true;
}

// --- vote (medium confidence only) ------------------------------------------------

function buildStalenessVotePrompt(task, flag) {
  const ctx = task.promptContext || {};
  return [
    'You are deciding whether a stuck pipeline task is DEAD -- meaning: the work it asks for',
    'is already done, it duplicates another task, its premise no longer matches the code, or',
    'it can never be built as written and should be retired rather than left in the queue.',
    '',
    `TASK: ${task.title || task.id}`,
    `CURRENT STATE: ${task.status || 'unknown'} | last blocked reason: ${(task.blockedReason || '(none)').slice(0, 300)}`,
    '',
    'ORIGINAL REQUEST:',
    (ctx.rawText || task.title || '(none)').slice(0, 1800),
    '',
    `A deterministic check flagged this as "${flag.reason}" (${flag.disposition}). Evidence:`,
    ...flag.evidence.map((e) => `- ${e}`),
    '',
    'Start your reply with CONFIRM or DENY on a line of its own, then 1-3 sentences of reasoning:',
    '- CONFIRM = yes, this task is dead / should be retired or re-scoped (the evidence holds up).',
    '- DENY = no, this is still valid work the pipeline should keep trying (the evidence is wrong or weak).',
  ].join('\n');
}

async function runVote(task, flag, majorityVote) {
  const vote = await majorityVote({
    prompt: buildStalenessVotePrompt(task, flag),
    classify: classifyVote(['CONFIRM', 'DENY'], 15),
    n: VOTES,
    minAgreeing: MIN_AGREEING,
    temperature: 0.2,
    source: 'staleness_audit',
  });
  return vote;
}

// --- sweep ------------------------------------------------------------------------

function readTasks(pipelineDir, dirNames) {
  const out = [];
  for (const d of dirNames) {
    const dir = path.join(pipelineDir, 'queue', d);
    let names;
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of names) {
      if (ent.isDirectory()) {
        // drafting/<instance>/ subdirs
        try {
          for (const f of fs.readdirSync(path.join(dir, ent.name))) {
            if (f.endsWith('.json')) pushTask(out, path.join(dir, ent.name, f), d);
          }
        } catch { /* skip */ }
        continue;
      }
      if (ent.name.endsWith('.json')) pushTask(out, path.join(dir, ent.name), d);
    }
  }
  return out;
}

function pushTask(arr, filePath, state) {
  try {
    const task = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (task && task.id) arr.push({ task, filePath, state });
  } catch { /* malformed -- skip */ }
}

function recentDoneTasks(pipelineDir, limit) {
  const dir = path.join(pipelineDir, 'queue', 'done');
  let entries;
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
      .map((f) => ({ f, m: safeMtime(path.join(dir, f)) }))
      .sort((a, b) => b.m - a.m).slice(0, limit);
  } catch { return []; }
  const out = [];
  for (const { f } of entries) {
    try {
      const t = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (t && t.id) { t.state = 'done'; out.push(t); }
    } catch { /* skip */ }
  }
  return out;
}

function safeMtime(p) { try { return fs.statSync(p).mtimeMs; } catch { return 0; } }

// Re-check that the task file still exists at its captured path. Called immediately before
// each write (writeFlag, writeKeep, advisory write) to detect the race where another
// process moved or deleted the task between our initial read and the write. If the file
// is gone, we skip the write and log -- never recreate a ghost record at a stale path.
//
// NOTE: There is a residual race window between this check and the actual file open() in
// writeFlag/writeKeep (both use 'r+' to fail fast if the file disappears in that gap). This
// is acceptable for local filesystem operations but not zero.
function verifySameQueueState(filePath, taskId) {
  try {
    if (!fs.existsSync(filePath)) {
      console.error(`[adhoc-staleness-flag] ${taskId}: file no longer at captured path ${filePath}, skipping write`);
      return false;
    }
    return true;
  } catch (e) {
    console.error(`[adhoc-staleness-flag] ${taskId}: error checking file existence at ${filePath}: ${e && e.message}`);
    return false;
  }
}

// --- same-hub sibling guard -----------------------------------------------------------
// Pieces of one decomposed hub repeat the same contract text, so they overlap heavily without
// being duplicates. This runs BEFORE the duplicate-of overlap result is acted on: a same-hub pair
// never takes the high-confidence retire path. Missing/empty fields never match.

function nonEmptyStr(v) { return typeof v === 'string' && v.trim() !== ''; }

// States whose records count as 'live pieces' of a feature (HUB0498 cap).
const LIVE_PIECE_STATES = new Set(['pending', 'adhoc', 'drafting', 'coordinating', 'needs-clarification']);

// True when another live record (from the already-loaded corpus) shares a feature signal with task.
function hasOtherLivePieces(task, corpus) {
  return corpus.some((o) => o && o.id && o.id !== task.id && LIVE_PIECE_STATES.has(String(o.state)) && siblingsShareFeatureOrChain(task, o));
}

function hubIdPrefix(id) {
  const m = /^(HUB\d+)-\d+$/.exec(String(id || ''));
  return m ? m[1] : null;
}

// Returns a hub key string when a and b are pieces of the same hub, else null.
function sameHubKey(a, b) {
  if (!a || !b) return null;
  const fa = a.promptContext && a.promptContext.decomposedFrom;
  const fb = b.promptContext && b.promptContext.decomposedFrom;
  if (nonEmptyStr(fa) && nonEmptyStr(fb) && fa === fb) return `decomposedFrom:${fa}`;
  const ba = a.stacked && typeof a.stacked === 'object' ? a.stacked.branch : null;
  const bb = b.stacked && typeof b.stacked === 'object' ? b.stacked.branch : null;
  if (nonEmptyStr(ba) && nonEmptyStr(bb) && ba === bb) return `branch:${ba}`;
  const ha = hubIdPrefix(a.id);
  const hb = hubIdPrefix(b.id);
  if (ha && ha === hb) return ha;
  return null;
}

function paragraphsOf(t) {
  const raw = String((t && t.promptContext && t.promptContext.rawText) || '');
  return raw.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
}

// Derived copy (never mutates the task) without paragraphs that also appear verbatim in another
// piece of the same hub group.
function withoutRepeatedParagraphs(task, group) {
  const elsewhere = new Set();
  for (const o of group) {
    if (o.id === task.id) continue;
    for (const p of paragraphsOf(o)) elsewhere.add(p);
  }
  const kept = paragraphsOf(task).filter((p) => !elsewhere.has(p));
  return { id: task.id, title: task.title, promptContext: { rawText: kept.join('\n\n') } };
}

function lastAdvisoryDetail(task) {
  const h = Array.isArray(task.history) ? task.history : [];
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i] && h[i].stage === 'advisory') return h[i].detail;
  }
  return null;
}

// Mutates `candidates` entries / returns the filtered list. Counts suppressed pairs in
// summary.sameHubSuppressed and appends one advisory event per affected task (aggregated).
function applySameHubGuard({ scanned, corpus, candidates, dryRun, summary }) {
  const threshold = dupSimilarityThreshold();
  const out = candidates.slice();
  const candById = new Map(out.map((c) => [c.task.id, c]));
  const counted = new Set();
  const notes = new Map();
  for (const entry of scanned) {
    const { task } = entry;
    const mine = normalizeTaskTokens(task);
    if (mine.size < 4) continue;
    const family = corpus.filter((o) => o && o.id && o.id !== task.id && sameHubKey(task, o));
    const group = [task, ...family];
    for (const other of family) {
      const raw = jaccardSimilarity(mine, normalizeTaskTokens(other));
      if (raw < threshold) continue;
      const key = sameHubKey(task, other);
      if (siblingsShareFeatureOrChain(task, other)) summary.siblingFeatureGuard = (summary.siblingFeatureGuard || 0) + 1; // 'sibling-feature-guard' skip, counted
      const pairKey = [task.id, other.id].sort().join('|');
      if (!counted.has(pairKey)) { counted.add(pairKey); summary.sameHubSuppressed += 1; }
      const sa = normalizeTaskTokens(withoutRepeatedParagraphs(task, group));
      const sb = normalizeTaskTokens(withoutRepeatedParagraphs(other, group));
      const rem = (sa.size >= 4 && sb.size >= 4) ? jaccardSimilarity(sa, sb) : 0;
      const capped = rem >= threshold;
      const parts = notes.get(task.id) || [];
      parts.push(`duplicate-of suppressed: same hub ${key} as ${other.id} (raw overlap ${Math.round(raw * 100)}%, ${capped ? 'capped at medium' : 'cleared after removing repeated paragraphs'})`);
      notes.set(task.id, parts);

      let cand = candById.get(task.id);
      if (capped) {
        const dup = { id: other.id, state: other.state || other.status || null, sim: Number(rem.toFixed(2)), hubCapped: true };
        const evidence = `~${Math.round(rem * 100)}% token overlap with ${other.id} after removing paragraphs repeated across hub ${key} (same-hub sibling, capped at medium)`;
        if (!cand) {
          cand = { task, reasons: ['duplicate-of'], evidence: [evidence], duplicateOf: dup, lastActivityTs: 0, touchedFiles: [] };
          out.push(cand); candById.set(task.id, cand);
        } else if (cand.duplicateOf && !cand.duplicateOf.hubCapped && cand.duplicateOf.id !== other.id && cand.duplicateOf.sim >= rem) {
          // a cross-parent match is at least as strong: keep its existing high-confidence path
        } else {
          cand.duplicateOf = dup;
          if (!cand.reasons.includes('duplicate-of')) cand.reasons = [...cand.reasons, 'duplicate-of'];
          cand.evidence = [...(cand.evidence || []).filter((e) => !String(e).includes(`token overlap with ${other.id}`)), evidence];
        }
      } else if (cand && cand.duplicateOf && cand.duplicateOf.id === other.id) {
        cand.duplicateOf = null;
        cand.reasons = (cand.reasons || []).filter((r) => r !== 'duplicate-of');
        cand.evidence = (cand.evidence || []).filter((e) => !String(e).includes(`token overlap with ${other.id}`));
      }
    }
  }
  for (const entry of scanned) {
    const parts = notes.get(entry.task.id);
    if (!parts) continue;
    const text = [...new Set(parts)].sort().join('; ').slice(0, 400);
    if (dryRun || lastAdvisoryDetail(entry.task) === text) continue;
    // Re-check: has the task file moved or been deleted since we captured state?
    // If the file at the captured path no longer exists, another process moved or
    // removed it -- writing to the stale path would recreate a ghost record.
    if (!verifySameQueueState(entry.filePath, entry.task.id)) {
      summary.skipped += 1;
      continue;
    }
    try {
      appendHistoryEvent(entry.task, 'advisory', text);
      // NOTE: Same residual race window as writeFlag -- file could be deleted between
      // the verifySameQueueState check and this open(). 'r+' fails with ENOENT if the
      // file is gone, preventing a ghost record at a stale path.
      let fd;
      try {
        fd = fs.openSync(entry.filePath, 'r+');
      } catch (openErr) {
        if (openErr && openErr.code === 'ENOENT') {
          console.error(`[adhoc-staleness-flag] ${entry.task.id}: skipping advisory write, file no longer at captured path ${entry.filePath}`);
          continue;
        }
        throw openErr;
      }
      fs.closeSync(fd);
      fs.writeFileSync(entry.filePath, JSON.stringify(entry.task, null, 2));
    } catch (e) {
      console.error(`[adhoc-staleness-flag] ${entry.task.id}: ${e && e.message}`);
    }
  }
  return out.filter((c) => c.duplicateOf || (c.reasons || []).some((r) => r !== 'duplicate-of'));
}

// Time budget for one sweep (budgetMs, from the caller; omitted = no budget). clock is injectable for tests and defaults to a monotonic
// source (performance.now). gitRunner is injectable for tests; the default is the real adapter for repoRoot.
async function sweep({ pipelineDir, repoRoot, majorityVote, dryRun = false, now = Date.now(), knownRepoRoots, budgetMs, clock = () => performance.now(), gitRunner }) {
  const summary = { scanned: 0, flagged: 0, highConfidence: 0, voted: 0, confirmed: 0, dropped: 0, skipped: 0, errors: 0, sameHubSuppressed: 0, siblingFeatureGuard: 0, deferred: 0, wouldFlag: [] };
  const startMs = clock();
  const budgetExceeded = () => Number.isFinite(budgetMs) && clock() - startMs >= budgetMs;
  if (process.env.AGENT_MANAGER_ADHOC_STALENESS_FLAG === 'false') return summary;

  // Scoped to adhoc / brain-dump / manual tasks -- the "dead adhoc task" question. Other
  // stuck sources (observability_fix, function_length_review, ...) have their own handling
  // (blocked-drain, the hygiene ceiling) and the staleness_audit source still covers them.
  const scanned = readTasks(pipelineDir, SCAN_DIRS)
    .filter(({ task }) => task.domain === 'adhoc' || task.source === 'manual' || String(task.id).startsWith('adhoc-'));
  summary.scanned = scanned.length;
  if (scanned.length === 0) return summary;

  const corpus = [
    ...readTasks(pipelineDir, CORPUS_DIRS).map(({ task, state }) => ({ ...task, state })),
    ...recentDoneTasks(pipelineDir, RECENT_DONE_LIMIT),
  ];

  // One tick cache per sweep. Before classification, fetch each distinct stacked branch ONCE (one batched fetch for the repo) and mark it in the cache,
  // so resolveGroundingRef does not fetch the same branch again. A repo with no stacked branches makes no call. A branch whose fetch fails (or a
  // fetch when the budget is already spent) defers its records: they are left out of this tick and counted in summary.deferred.
  const tickCache = { fetched: new Set() };
  const deferredIds = new Set();
  const stackedOf = (task) => (task && task.stacked && task.stacked.branch) || null;
  const wanted = [...new Set(scanned.map(({ task }) => stackedOf(task)).filter(Boolean))];
  if (wanted.length) {
    const deferBranch = (b) => { for (const { task } of scanned) if (stackedOf(task) === b) deferredIds.add(task.id); };
    if (budgetExceeded()) {
      wanted.forEach(deferBranch);
    } else {
      const runner = gitRunner || createRealGitRunner(repoRoot);
      const timeoutMs = Number.isFinite(budgetMs) ? budgetMs - (clock() - startMs) : gitTimeoutMs();
      let results;
      try {
        results = runner.fetchBranches(repoRoot, wanted, timeoutMs);
      } catch (e) {
        console.error(`[adhoc-staleness-flag] prefetch failed for ${repoRoot}: ${e && e.message}`);
        results = new Map();
      }
      for (const b of wanted) {
        tickCache.fetched.add(tickCacheKey(repoRoot, b));
        if (!results || results.get(b) !== true) {
          console.error(`[adhoc-staleness-flag] fetch of ${b} failed or timed out; deferring its records this tick`);
          deferBranch(b);
        }
      }
    }
  }
  summary.deferred += deferredIds.size;
  const live = scanned.filter(({ task }) => !deferredIds.has(task.id));

  const rawCandidates = findStalenessCandidates(
    live.map((s) => s.task), {}, now, { repoRoot, corpusTasks: corpus, knownRepoRoots, tickCache },
  );
  const candidates = applySameHubGuard({ scanned: live, corpus, candidates: rawCandidates, dryRun, summary });
  // Attach the full matched record so classifyStaleTask can gate duplicate-of retire on shared file targets.
  for (const c of candidates) {
    if (c.duplicateOf && !c.duplicateOf.record) {
      const rec = corpus.find((o) => o && o.id === c.duplicateOf.id);
      if (rec) c.duplicateOf.record = rec;
    }
  }
  for (const c of candidates) { if (hasOtherLivePieces(c.task, corpus)) c.featureGuarded = true; }
  const byId = new Map(scanned.map((s) => [s.task.id, s]));

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    // Budget check between records: once spent, stop. Remaining records get no flag and are counted in summary.deferred.
    if (budgetExceeded()) { summary.deferred += candidates.length - i; break; }
    const entry = byId.get(candidate.task.id);
    if (!entry) continue;
    const { task, filePath } = entry;

    if (keepCooldownActive(task, now)) { summary.skipped += 1; continue; }

    // Re-check: has the task file moved or been deleted since we captured state?
    // If the file at the captured path no longer exists, another process moved or
    // removed it -- writing to the stale path would recreate a ghost record.
    if (!verifySameQueueState(filePath, task.id)) {
      summary.skipped += 1;
      continue;
    }

    const taskText = (candidate.task.promptContext && candidate.task.promptContext.rawText) || candidate.task.title || '';
    const flag = classifyStaleTask(candidate, taskText);
    if (!flag) { summary.skipped += 1; continue; }
    if (existingFlagIsFresh(task, flag.reason, now)) { summary.skipped += 1; continue; }

    if (dryRun) {
      summary.wouldFlag.push({ id: task.id, state: entry.state, ...flag });
      summary.flagged += 1;
      continue;
    }

    try {
      if (flag.confidence === 'high') {
        if (writeFlag(filePath, task, flag, now) === false) { summary.skipped += 1; continue; }
        summary.flagged += 1; summary.highConfidence += 1;
        continue;
      }
      // medium -> optionally a capped CONFIRM/DENY vote; otherwise stamp directly.
      // A low-confidence (different-files) flag is never sent to the CONFIRM/DENY vote, so it cannot be promoted by a vote.
      if (flag.confidence === 'low' || !VOTE_ENABLED || !majorityVote || summary.voted >= MAX_VOTES_PER_SWEEP) {
        if (writeFlag(filePath, task, flag, now) === false) { summary.skipped += 1; continue; }
        summary.flagged += 1; continue;
      }
      summary.voted += 1;
      let vote;
      try {
        vote = await runVote(task, flag, majorityVote);
      } catch (e) {
        if (isForgePause(e)) { summary.paused = true; break; }   // the Forge family holds the GPU: stop this sweep quietly -- no history note, no stamp
        // all votes hard-failed (infra) -- stamp the medium flag anyway so the human sees it
        if (writeFlag(filePath, task, { ...flag, voteResult: 'vote-error' }, now) === false) { summary.skipped += 1; continue; }
        summary.flagged += 1; summary.errors += 1;
        continue;
      }
      const votedAt = new Date(now).toISOString();
      if (vote.confident && vote.verdict === 'CONFIRM') {
        if (writeFlag(filePath, task, { ...flag, confidence: 'high', confidenceSource: 'model-vote', votedAt, voteResult: `CONFIRM ${vote.realVoteCount}/${vote.requestedVotes}` }, now) === false) { summary.skipped += 1; continue; }
        summary.flagged += 1; summary.confirmed += 1;
      } else if (vote.confident && vote.verdict === 'DENY') {
        if (writeKeep(filePath, task, `vote DENY ${vote.realVoteCount}/${vote.requestedVotes}`, now) === false) { summary.skipped += 1; continue; }
        summary.dropped += 1;
      } else {
        if (writeFlag(filePath, task, { ...flag, votedAt, voteResult: 'inconclusive' }, now) === false) { summary.skipped += 1; continue; }
        summary.flagged += 1;
      }
    } catch (e) {
      console.error(`[adhoc-staleness-flag] ${task.id}: ${e && e.message}`);
      summary.errors += 1;
    }
  }
  return summary;
}

module.exports = { classifyStaleTask, sweep, sameHubKey, applySameHubGuard, buildStalenessVotePrompt, FLAG_TTL_MS, KEEP_COOLDOWN_MS };

// --- CLI --------------------------------------------------------------------------
if (require.main === module) {
  const dryRun = process.argv.includes('--dry-run');
  const { pipelineDir, repoRoot } = getConfig();
  let majorityVote = null;
  if (!dryRun) {
    try { ({ majorityVote } = require('./local-client.js')); } catch { /* votes just won't run */ }
    if (majorityVote) majorityVote = require('./lib/sweep-gpu-lock.js').lockedModelFn(majorityVote, { phase: 'adhoc-staleness-flag' });
  }
  sweep({ pipelineDir, repoRoot, majorityVote, dryRun })
    .then((s) => {
      if (dryRun) {
        for (const w of s.wouldFlag) {
          console.log(`\n[${w.confidence}] ${w.id}  (${w.state})`);
          console.log(`  reason: ${w.reason} -> ${w.disposition}`);
          for (const e of w.evidence) console.log(`  - ${e}`);
        }
        console.log(`\nwould flag ${s.flagged} / scanned ${s.scanned}`);
      } else {
        console.log(`adhoc-staleness-flag: scanned=${s.scanned} flagged=${s.flagged} (high=${s.highConfidence} voted=${s.voted} confirmed=${s.confirmed} dropped=${s.dropped}) skipped=${s.skipped} sameHubSuppressed=${s.sameHubSuppressed} errors=${s.errors}`);
      }
      process.exit(0);
    })
    .catch((e) => { console.error('[adhoc-staleness-flag]', e && e.stack || e); process.exit(0); });
}
