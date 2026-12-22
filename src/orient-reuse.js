'use strict';

// Orient notes are reused on a retry (owner 2026-11-30: cloud token use must come down). Measured on the cloud lanes since 2026-11-13: repeat orient passes
// were 12% of all orient + implement input (69M tokens); one task was oriented 42 times. An orient pass reads code and writes notes; when neither the code
// it read nor the task changed, running it again buys nothing.
//
// The notes of an earlier attempt are reused when ALL of these hold:
//   - task.orientNotes is non-empty text and task.orientBaseSha is set (the commit the notes were written against);
//   - the task text is the same (task.orientTextHash equals the hash of promptContext.rawText now);
//   - no file the notes cite changed between task.orientBaseSha and the current commit of the repo.
// Anything unknown means orient again: no sha, a git error, a sha git does not know. Kill switch AGENT_MANAGER_ORIENT_REUSE=false.
// No timer, no sweep: asked once, at the orient step of a draft attempt (src/local-draft.js runPlanPass).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MAX_CITED = 60;
// A repo-relative path with a file extension, as orient notes write it ('src/widget.js:40', '`python/dashboard/app.py`').
const PATH_RE = /(?:^|[\s`'"(\[])((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})(?=[:\s`'")\],.;]|$)/g;

function textHash(task) {
  const raw = task && task.promptContext && typeof task.promptContext.rawText === 'string' ? task.promptContext.rawText : '';
  return crypto.createHash('sha1').update(raw).digest('hex');
}

// The files the notes cite that exist in the repo (relative paths, no duplicates, at most MAX_CITED).
function citedFiles(notes, repoRoot, exists = (p) => fs.existsSync(p)) {
  const out = [];
  if (typeof notes !== 'string' || !repoRoot) return out;
  for (const m of notes.matchAll(PATH_RE)) {
    const rel = m[1].replace(/^\.\//, '');
    if (rel.startsWith('/') || rel.includes('..') || out.includes(rel)) continue;
    let there = false;
    try { there = exists(path.join(repoRoot, rel)); } catch (_) { there = false; }
    if (there) out.push(rel);
    if (out.length >= MAX_CITED) break;
  }
  return out;
}

function defaultGit(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 });
}

// The commit the repo checkout is on, or null.
function currentSha(repoRoot, git = defaultGit) {
  try {
    const sha = String(git(['rev-parse', 'HEAD'], repoRoot)).trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch (_) { return null; }
}

// The cited files that differ between two commits; null when git cannot say (then nothing is reused).
function changedBetween(repoRoot, fromSha, toSha, files, git = defaultGit) {
  if (!files.length) return [];
  if (fromSha === toSha) return [];
  try {
    return String(git(['diff', '--name-only', fromSha, toSha, '--', ...files], repoRoot)).split('\n').map((l) => l.trim()).filter(Boolean);
  } catch (_) { return null; }
}

// Pure. -> { reuse: boolean, why: string }
function canReuseOrient({ task, changedFiles, textHashNow, env = process.env }) {
  if (String(env.AGENT_MANAGER_ORIENT_REUSE || '').trim().toLowerCase() === 'false') return { reuse: false, why: 'reuse is switched off' };
  if (!task || typeof task.orientNotes !== 'string' || !task.orientNotes.trim()) return { reuse: false, why: 'no notes from an earlier attempt' };
  if (typeof task.orientBaseSha !== 'string' || !task.orientBaseSha) return { reuse: false, why: 'the notes carry no base commit' };
  if (task.orientTextHash !== textHashNow) return { reuse: false, why: 'the task text changed' };
  if (!Array.isArray(changedFiles)) return { reuse: false, why: 'git could not compare the base commits' };
  if (changedFiles.length) return { reuse: false, why: `${changedFiles.length} cited file(s) changed on the base (${changedFiles.slice(0, 3).join(', ')})` };
  return { reuse: true, why: `reused notes from ${task.orientBaseSha.slice(0, 7)}` };
}

// What the orient step asks. -> { reuse, why, baseSha (current commit or null), textHash }. Never throws.
function decideOrientReuse(task, { repoRoot, env = process.env, git = defaultGit, exists } = {}) {
  const hash = textHash(task);
  let baseSha = null;
  try {
    baseSha = repoRoot ? currentSha(repoRoot, git) : null;
    const hasNotes = task && typeof task.orientNotes === 'string' && task.orientNotes.trim() && typeof task.orientBaseSha === 'string' && task.orientBaseSha;
    const changed = hasNotes && baseSha ? changedBetween(repoRoot, task.orientBaseSha, baseSha, citedFiles(task.orientNotes, repoRoot, exists), git) : null;
    return { ...canReuseOrient({ task, changedFiles: changed, textHashNow: hash, env }), baseSha, textHash: hash };
  } catch (_) {
    return { reuse: false, why: 'the reuse check failed', baseSha, textHash: hash };
  }
}

module.exports = { decideOrientReuse, canReuseOrient, citedFiles, changedBetween, currentSha, textHash, MAX_CITED };
