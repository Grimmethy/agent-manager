'use strict';

// Pure continuation-isolation helpers (step 1 of 4: the module only; no callers yet).
//
// - validateReject: a reject is valid only if its quoted requirement, lowercased with
//   whitespace collapsed, appears in the normalized task text. No similarity threshold.
// - writeHandoff / readHandoff: JSON handoff file in a caller-supplied state dir, written
//   atomically. readHandoff returns null on unreadable input and logs best-effort.
// - buildWorktreeContext: lists uncommitted paths via an injected runner. Never infers a
//   reject from worktree state.

const path = require('path');
const { writeJsonAtomicSync } = require('../atomic-write.js');
const { logPipelineEvent } = require('../pipeline-history.js');

const HANDOFF_FILENAME = 'continuation-handoff.json';
const WORKTREE_LABEL = 'uncommitted from prior pass: verify';

function normalize(s) {
  return String(s).toLowerCase().replace(/\s+/g, ' ').trim();
}

function validateReject(reject, taskText) {
  if (!reject || typeof reject.quote !== 'string') return false;
  const quote = normalize(reject.quote);
  if (!quote) return false;
  return normalize(taskText == null ? '' : taskText).includes(quote);
}

function writeHandoff(stateDir, handoff) {
  writeJsonAtomicSync(path.join(stateDir, HANDOFF_FILENAME), handoff);
}

function readHandoff(stateDir, { pipelineDir } = {}) {
  const file = path.join(stateDir, HANDOFF_FILENAME);
  try {
    return JSON.parse(require('fs').readFileSync(file, 'utf8'));
  } catch (e) {
    logPipelineEvent(pipelineDir, 'continuation-handoff-unreadable', {
      file,
      error: e && e.message ? e.message : String(e),
    });
    return null;
  }
}

// runner(cmd, args) -> stdout string; throws on failure.
function buildWorktreeContext(runner) {
  let out;
  try {
    out = runner('git', ['status', '--porcelain']);
  } catch {
    return 'worktree unavailable';
  }
  const paths = String(out == null ? '' : out)
    .split('\n')
    .filter((line) => line.length > 3)
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
  if (paths.length === 0) return `${WORKTREE_LABEL}: (none)`;
  return `${WORKTREE_LABEL}:\n${paths.map((p) => `- ${p}`).join('\n')}`;
}

module.exports = { validateReject, writeHandoff, readHandoff, buildWorktreeContext, HANDOFF_FILENAME };
